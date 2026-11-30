import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useCallback, useEffect, useMemo, useRef } from 'react'

import { translateNow } from '@/i18n'
import { normalizePathKey } from '@/lib/path-url'
import { $connection } from '@/store/session'
import { $workspaceChangeTick, consumeWorkspaceChange } from '@/store/workspace-events'

import { clearProjectDirCache, type ProjectTreeEntry, readProjectDir } from './ipc'

export interface TreeNode {
  /** Absolute filesystem path. Doubles as react-arborist node id. */
  id: string
  name: string
  /** Drives arborist's leaf-vs-expandable decision via childrenAccessor. */
  isDirectory: boolean
  /** `undefined` = directory, children not yet loaded. `[]` = loaded empty. */
  children?: TreeNode[]
  /** True while a readDir for this folder is in flight. */
  loading?: boolean
  /** Synthetic loading/error rows are not real filesystem entries. */
  placeholder?: 'error' | 'loading'
  /** Last error code from readDir (e.g. EACCES). Cleared on next successful load. */
  error?: string
}

const PLACEHOLDER_ID = '__loading__'
const ERROR_PLACEHOLDER_ID = '__error__'

function makeNode(path: string, name: string, isDirectory: boolean): TreeNode {
  return { id: path, isDirectory, name }
}

function patchNode(nodes: TreeNode[] | undefined | null, id: string, patch: (n: TreeNode) => TreeNode): TreeNode[] {
  if (!nodes) {
    return []
  }

  const targetKey = normalizePathKey(id)

  return nodes.map(n => {
    if (normalizePathKey(n.id) === targetKey) {
      return patch(n)
    }

    if (n.children && n.children.length > 0) {
      return { ...n, children: patchNode(n.children, id, patch) }
    }

    return n
  })
}

function findNode(nodes: TreeNode[], id: string): null | TreeNode {
  const targetKey = normalizePathKey(id)

  for (const node of nodes) {
    if (normalizePathKey(node.id) === targetKey) {
      return node
    }

    if (node.children?.length) {
      const hit = findNode(node.children, id)

      if (hit) {
        return hit
      }
    }
  }

  return null
}

// Merge a freshly-read dir's entries into its existing children: keep surviving
// nodes (subtrees intact), replace entries whose file/dir kind flipped, add new,
// and drop deleted. Non-recursive — a grandchild dir only re-reads when it's
// itself in the change set.
function mergeChildren(existing: TreeNode[], entries: ProjectTreeEntry[]): TreeNode[] {
  const byId = new Map(existing.filter(node => !node.placeholder).map(node => [node.id, node]))

  return entries.map(entry => {
    const prev = byId.get(entry.path)

    if (!prev || prev.isDirectory !== entry.isDirectory) {
      return makeNode(entry.path, entry.name, entry.isDirectory)
    }

    return prev.name === entry.name ? prev : { ...prev, name: entry.name }
  })
}

function placeholderChild(parentId: string): TreeNode {
  return {
    id: `${parentId}::${PLACEHOLDER_ID}`,
    isDirectory: false,
    name: translateNow('rightSidebarExtras.loadingTree'),
    placeholder: 'loading'
  }
}

function errorChild(parentId: string, error: string | undefined): TreeNode {
  return {
    id: `${parentId}::${ERROR_PLACEHOLDER_ID}`,
    isDirectory: false,
    name: translateNow(
      'rightSidebarExtras.unableToRead',
      error || translateNow('rightSidebarExtras.readErrorFallback')
    ),
    placeholder: 'error'
  }
}

export interface UseProjectTreeResult {
  /** Bumped by collapseAll so callers can remount the tree fully collapsed. */
  collapseNonce: number
  data: TreeNode[]
  /** Directory actually displayed — differs from the requested cwd when the
   *  session's recorded cwd no longer exists and we fell back to the default
   *  workspace dir. */
  effectiveCwd: string
  openState: Record<string, boolean>
  rootError: string | null
  rootLoading: boolean
  collapseAll: () => void
  loadChildren: (id: string) => Promise<void>
  refreshRoot: () => Promise<void>
  setNodeOpen: (id: string, open: boolean) => void
}

interface ProjectTreeState {
  collapseNonce: number
  cwd: string
  data: TreeNode[]
  loaded: boolean
  openState: Record<string, boolean>
  requestId: number
  /** Directory the displayed entries were read from ('' until first load). */
  resolvedCwd: string
  rootError: string | null
  rootLoading: boolean
}

const initialState: ProjectTreeState = {
  collapseNonce: 0,
  cwd: '',
  data: [],
  loaded: false,
  openState: {},
  requestId: 0,
  resolvedCwd: '',
  rootError: null,
  rootLoading: false
}

const inflight = new Set<string>()
const $projectTree = atom<ProjectTreeState>(initialState)
let nextRootRequestId = 0
let lastConnectionKey = ''

// While the root is errored or showing a fallback (ENOENT during a session's
// cwd race, a folder that reappears after a checkout, a remote that wasn't
// ready), back off 3s → 10s → 30s and pause completely while the window is
// hidden so missing directories never hammer IPC in the background.
const ROOT_ERROR_RETRY_DELAYS_MS = [3_000, 10_000, 30_000] as const

function setProjectTree(updater: (current: ProjectTreeState) => ProjectTreeState) {
  $projectTree.set(updater($projectTree.get()))
}

function clearProjectTree() {
  nextRootRequestId += 1
  inflight.clear()
  $projectTree.set({ ...initialState, requestId: nextRootRequestId })
}

/** Sessions record their launch cwd; deleted worktrees and remote-backend
 *  paths arrive here as directories that don't exist on this machine. Rather
 *  than bricking the tree, display the sanitized workspace fallback (main
 *  prefers the configured default project dir). Local connections only —
 *  remote trees are read through the remote bridge. */
async function fallbackRootFor(cwd: string): Promise<string | null> {
  if ($connection.get()?.mode === 'remote') {
    return null
  }

  const sanitize = window.hermesDesktop?.sanitizeWorkspaceCwd

  if (!sanitize) {
    return null
  }

  try {
    const { cwd: fallback, sanitized } = await sanitize(cwd)

    return sanitized && fallback && fallback !== cwd ? fallback : null
  } catch {
    return null
  }
}

async function loadRoot(
  cwd: string,
  { force = false, preserveError = false }: { force?: boolean; preserveError?: boolean } = {}
) {
  if (!cwd) {
    clearProjectTree()

    return
  }

  const current = $projectTree.get()

  if (!force && current.cwd === cwd && (current.loaded || current.rootLoading)) {
    return
  }

  const requestId = nextRootRequestId + 1
  nextRootRequestId = requestId
  inflight.clear()

  if (force || current.cwd !== cwd) {
    clearProjectDirCache(cwd)
  }

  const keepError = preserveError && current.cwd === cwd && Boolean(current.rootError)

  $projectTree.set({
    collapseNonce: current.collapseNonce,
    cwd,
    data: keepError ? current.data : [],
    loaded: keepError ? current.loaded : false,
    openState: current.cwd === cwd ? current.openState : {},
    requestId,
    resolvedCwd: keepError ? current.resolvedCwd : '',
    rootError: keepError ? current.rootError : null,
    rootLoading: !keepError
  })

  let resolvedCwd = cwd
  let { entries, error } = await readProjectDir(cwd, cwd)

  if (error) {
    const fallback = await fallbackRootFor(cwd)

    if (fallback) {
      const retry = await readProjectDir(fallback, fallback)

      if (!retry.error) {
        resolvedCwd = fallback
        entries = retry.entries
        error = undefined
      }
    }
  }

  setProjectTree(latest => {
    if (latest.cwd !== cwd || latest.requestId !== requestId) {
      return latest
    }

    return {
      ...latest,
      data: error ? [] : entries.map(e => makeNode(e.path, e.name, e.isDirectory)),
      loaded: true,
      resolvedCwd,
      rootError: error || null,
      rootLoading: false
    }
  })
}

export function resetProjectTreeState() {
  lastConnectionKey = ''
  clearProjectTree()
  clearProjectDirCache()
}

// Non-destructive live refresh as the agent edits: preserves expansion + loaded
// subtrees (stable absolute-path ids let rows animate in/out), never collapses.
// Targeted by default — re-reads only the changed dirs in `change`; the root and
// untouched folders never touch the filesystem or re-render. Falls back to
// re-reading every loaded dir only when the mutation is opaque (a terminal
// command / a path we couldn't resolve) — see store/workspace-events.
async function revalidateTree(cwd: string, change: { dirs: string[]; full: boolean }): Promise<void> {
  const state = $projectTree.get()

  if (!cwd || state.cwd !== cwd || !state.loaded) {
    return
  }

  const rootPath = state.resolvedCwd || cwd

  if (!change.full && change.dirs.length) {
    // Only re-read changed dirs that are actually loaded (root, or an expanded
    // folder); a change inside a collapsed/absent dir isn't visible → skip.
    // Resolve back to the tree's native node id / rootPath spelling so Windows
    // separator/casing differences (`D:/repo/src` vs `D:\repo\src`) still match.
    const rootKey = normalizePathKey(rootPath)
    const targetByKey = new Map<string, string>()

    for (const dir of change.dirs) {
      const dirKey = normalizePathKey(dir)

      if (dirKey === rootKey) {
        targetByKey.set(dirKey, rootPath)

        continue
      }

      const existing = findNode(state.data, dir)

      if (existing?.children) {
        targetByKey.set(dirKey, existing.id)
      }
    }

    const targets = [...targetByKey.values()]

    if (!targets.length) {
      return
    }

    const reads = await Promise.all(targets.map(async dir => ({ dir, ...(await readProjectDir(dir, rootPath)) })))

    setProjectTree(latest => {
      if (latest.cwd !== cwd || !latest.loaded) {
        return latest
      }

      let data = latest.data

      for (const { dir, entries, error } of reads) {
        if (error) {
          continue // keep last-known children on a transient read error
        }

        data =
          normalizePathKey(dir) === rootKey
            ? mergeChildren(data, entries)
            : patchNode(data, dir, node =>
                node.children ? { ...node, children: mergeChildren(node.children, entries), error: undefined } : node
              )
      }

      return data === latest.data ? latest : { ...latest, data }
    })

    return
  }

  // Opaque fallback: reconcile every loaded dir. Siblings read concurrently
  // (Promise.all keeps order); loaded subfolders recurse.
  const reconcile = async (dirPath: string, existing: TreeNode[]): Promise<{ nodes: TreeNode[]; ok: boolean }> => {
    const { entries, error } = await readProjectDir(dirPath, rootPath)

    if (error) {
      return { nodes: existing, ok: false }
    }

    const byId = new Map(existing.filter(node => !node.placeholder).map(node => [node.id, node]))

    const nodes = await Promise.all(
      entries.map(async entry => {
        const prev = byId.get(entry.path)

        if (!prev || prev.isDirectory !== entry.isDirectory) {
          return makeNode(entry.path, entry.name, entry.isDirectory)
        }

        if (prev.isDirectory && prev.children) {
          const childResult = await reconcile(prev.id, prev.children)

          return childResult.ok
            ? { ...prev, children: childResult.nodes, error: undefined }
            : { ...prev, children: childResult.nodes }
        }

        return prev.name === entry.name ? prev : { ...prev, name: entry.name }
      })
    )

    return { nodes, ok: true }
  }

  const rootResult = await reconcile(rootPath, state.data)

  if (rootResult.ok) {
    setProjectTree(latest => (latest.cwd === cwd && latest.loaded ? { ...latest, data: rootResult.nodes } : latest))
  }
}

/**
 * Lazy-loads a directory tree rooted at `cwd`. Children are fetched on first
 * expand and cached in this feature-owned atom so unrelated chat rerenders or
 * remounts cannot reset the browser. A placeholder leaf renders so the
 * disclosure caret shows for unloaded folders. `refreshRoot` invalidates the
 * whole tree (used after cwd change or manual refresh).
 */
export function useProjectTree(cwd: string): UseProjectTreeResult {
  const state = useStore($projectTree)
  const connection = useStore($connection)
  const workspaceTick = useStore($workspaceChangeTick)
  const connectionKey = `${connection?.mode || 'local'}:${connection?.profile || ''}:${connection?.baseUrl || ''}`

  const refreshRoot = useCallback(() => loadRoot(cwd, { force: true }), [cwd])

  const setNodeOpen = useCallback(
    (id: string, open: boolean) => {
      setProjectTree(current => {
        if (current.cwd !== cwd || current.openState[id] === open) {
          return current
        }

        return {
          ...current,
          openState: {
            ...current.openState,
            [id]: open
          }
        }
      })
    },
    [cwd]
  )

  // Clears the recorded open state and bumps the nonce; the tree is keyed on
  // the nonce so it remounts with everything collapsed (loaded children stay
  // cached in `data`, just hidden).
  const collapseAll = useCallback(() => {
    setProjectTree(current => {
      if (current.cwd !== cwd) {
        return current
      }

      return { ...current, collapseNonce: current.collapseNonce + 1, openState: {} }
    })
  }, [cwd])

  const loadChildren = useCallback(
    async (id: string) => {
      if (!cwd || inflight.has(id)) {
        return
      }

      inflight.add(id)

      setProjectTree(current => {
        if (current.cwd !== cwd) {
          return current
        }

        return {
          ...current,
          data: patchNode(current.data, id, n => ({ ...n, loading: true, children: [placeholderChild(n.id)] }))
        }
      })

      const rootPath = $projectTree.get().resolvedCwd || cwd
      const { entries, error } = await readProjectDir(id, rootPath)

      inflight.delete(id)

      setProjectTree(current => {
        if (current.cwd !== cwd) {
          return current
        }

        return {
          ...current,
          data: patchNode(current.data, id, n => ({
            ...n,
            loading: false,
            error: error || undefined,
            children: error ? [errorChild(n.id, error)] : entries.map(e => makeNode(e.path, e.name, e.isDirectory))
          }))
        }
      })
    },
    [cwd]
  )

  const lastConsumedTickRef = useRef(0)
  const rootRetryAttemptRef = useRef(0)

  // Live, non-destructive refresh when the agent touches the tree (skip the
  // very first render: tick 0 is the initial value, not a real change). Only
  // consume once the workspace tick actually advances and the root has loaded
  // for `cwd`, so ticks arriving during initial load or cwd switches aren't lost.
  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (workspaceTick > lastConsumedTickRef.current && state.loaded && state.cwd === cwd) {
      lastConsumedTickRef.current = workspaceTick
      void revalidateTree(cwd, consumeWorkspaceChange())
    }
  }, [workspaceTick, cwd, state.loaded, state.cwd])

  useEffect(() => {
    const connectionChanged = lastConnectionKey !== '' && lastConnectionKey !== connectionKey
    lastConnectionKey = connectionKey

    if (connectionChanged) {
      clearProjectDirCache()
      void loadRoot(cwd, { force: true })

      return
    }

    void loadRoot(cwd)
  }, [connectionKey, cwd])

  // Self-heal: an errored root re-probes with exponential backoff (3s → 10s →
  // 30s) while visible, and pauses while hidden. Retry attempts persist in a
  // ref (reset only on cwd change, success, or tab visibility restore) and
  // preserve `rootError` mid-probe so backoff steps up instead of resetting.
  const hasRootError = Boolean(state.rootError)

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    rootRetryAttemptRef.current = 0
  }, [cwd])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (!hasRootError) {
      rootRetryAttemptRef.current = 0
    }
  }, [hasRootError])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (!cwd || state.cwd !== cwd || !hasRootError) {
      return
    }

    let cancelled = false
    let inFlight = false
    let timer: number | null = null

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }

    const scheduleRetry = () => {
      clearTimer()

      if (cancelled || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
        return
      }

      const delay = ROOT_ERROR_RETRY_DELAYS_MS[Math.min(rootRetryAttemptRef.current, ROOT_ERROR_RETRY_DELAYS_MS.length - 1)]

      timer = window.setTimeout(() => {
        timer = null

        if (cancelled || inFlight) {
          return
        }

        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
          return
        }

        inFlight = true
        void loadRoot(cwd, { force: true, preserveError: true }).finally(() => {
          inFlight = false

          if (!cancelled) {
            rootRetryAttemptRef.current += 1
            scheduleRetry()
          }
        })
      }, delay)
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        rootRetryAttemptRef.current = 0
        scheduleRetry()
      } else {
        clearTimer()
      }
    }

    scheduleRetry()

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      clearTimer()

      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [cwd, hasRootError, state.cwd])

  // While showing the fallback root, quietly re-probe the session's real cwd
  // (a worktree re-created, a checkout restored) with exponential backoff
  // (3s → 10s → 30s) while visible, pausing completely when hidden.
  const usingFallback = state.cwd === cwd && Boolean(state.resolvedCwd) && state.resolvedCwd !== cwd

  useEffect(() => {
    if (!cwd || !usingFallback) {
      return
    }

    let cancelled = false
    let attempt = 0
    let inFlight = false
    let timer: number | null = null

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }

    const scheduleProbe = () => {
      clearTimer()

      if (cancelled || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
        return
      }

      const delay = ROOT_ERROR_RETRY_DELAYS_MS[Math.min(attempt, ROOT_ERROR_RETRY_DELAYS_MS.length - 1)]

      timer = window.setTimeout(() => {
        timer = null

        if (cancelled || inFlight || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
          return
        }

        inFlight = true
        void readProjectDir(cwd, cwd)
          .then(({ error }) => {
            if (cancelled) {
              return
            }

            if (!error) {
              void loadRoot(cwd, { force: true })
            } else {
              attempt += 1
              scheduleProbe()
            }
          })
          .finally(() => {
            inFlight = false
          })
      }, delay)
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        attempt = 0
        scheduleProbe()
      } else {
        clearTimer()
      }
    }

    scheduleProbe()

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      clearTimer()

      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [cwd, usingFallback])

  return useMemo(
    () => ({
      collapseAll,
      collapseNonce: state.cwd === cwd ? state.collapseNonce : 0,
      data: state.cwd === cwd ? state.data : [],
      effectiveCwd: state.cwd === cwd && state.resolvedCwd ? state.resolvedCwd : cwd,
      loadChildren,
      openState: state.cwd === cwd ? state.openState : {},
      refreshRoot,
      rootError: state.cwd === cwd ? state.rootError : null,
      rootLoading: state.cwd === cwd ? state.rootLoading : Boolean(cwd),
      setNodeOpen
    }),
    [
      collapseAll,
      cwd,
      loadChildren,
      refreshRoot,
      setNodeOpen,
      state.collapseNonce,
      state.cwd,
      state.data,
      state.openState,
      state.resolvedCwd,
      state.rootError,
      state.rootLoading
    ]
  )
}
