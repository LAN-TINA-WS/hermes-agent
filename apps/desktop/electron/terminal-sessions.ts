import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { rejectUnsafePathSyntax } from './hardening'
import { createSenderLifecycleRegistry, type SenderLike } from './sender-lifecycle'
import { isWslUncPath } from './wsl-path-bridge'

export const TERMINAL_MIN_COLS = 2
export const TERMINAL_MAX_COLS = 1000
export const TERMINAL_DEFAULT_COLS = 80

export const TERMINAL_MIN_ROWS = 2
export const TERMINAL_MAX_ROWS = 1000
export const TERMINAL_DEFAULT_ROWS = 24

export const TERMINAL_BATCH_INTERVAL_MS = 16
export const TERMINAL_HIGH_WATER_CHARS = 128 * 1024
export const TERMINAL_LOW_WATER_CHARS = 32 * 1024
export const TERMINAL_MAX_FLUSH_CHARS = 64 * 1024

export const TERMINAL_TREE_KILL_FALLBACK_MS = 750

const STRIPPED_TERMINAL_ENV_VARS = new Set([
  'npm_config_prefix',
  'no_color',
  'force_color',
  'colorfgbg',
  'hermes_desktop_remote_token',
  'hermes_dashboard_session_token',
  'electron_disable_sandbox',
  'electron_run_as_node',
  'node_options'
])

/**
 * Build a clean environment for integrated terminal PTYs. Strips npm dev vars,
 * color-suppression flags, Hermes auth secrets, and Electron/Node runtime
 * overrides (`ELECTRON_DISABLE_SANDBOX`, `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`).
 */
export function sanitizeTerminalShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: { appVersion?: string } = {}
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv }

  for (const key of Object.keys(env)) {
    const normalized = key.toLowerCase()

    if (
      normalized.startsWith('npm_config_') ||
      normalized.startsWith('npm_package_') ||
      STRIPPED_TERMINAL_ENV_VARS.has(normalized)
    ) {
      delete env[key]
    }
  }

  env.COLORTERM = 'truecolor'
  env.LC_CTYPE = env.LC_CTYPE || 'UTF-8'
  env.TERM = 'xterm-256color'
  env.TERM_PROGRAM = 'Hermes'

  if (options.appVersion) {
    env.TERM_PROGRAM_VERSION = options.appVersion
  }

  // Let a hermes/--tui launched in this pane know it's embedded in the desktop
  // GUI (build_environment_hints surfaces this). Distinct from HERMES_DESKTOP,
  // which marks the agent *backend* and gates cron/gateway behavior.
  env.HERMES_DESKTOP_TERMINAL = '1'

  return env
}

/**
 * Validate and resolve an integrated terminal working directory. Rejects UNC,
 * Windows device paths, and NTFS ADS via `rejectUnsafePathSyntax` BEFORE any
 * filesystem stat so `\\attacker\share` cannot trigger SMB/NTLMv2 auth.
 */
export function resolveSafeTerminalCwd(
  cwd: unknown,
  options: {
    homeDir: string
    expandUserPath?: (p: string) => string
    resolveLocalReadPath?: (p: string) => string
    statSync?: (p: string) => { isDirectory: () => boolean }
  }
): string {
  const raw = String(cwd || '').trim()

  if (!raw) {
    return options.homeDir
  }

  try {
    const allowRawWslUnc = isWslUncPath(raw)
    rejectUnsafePathSyntax(raw, 'Terminal cwd', { allowWslUnc: allowRawWslUnc })

    const expandedRaw = options.expandUserPath ? options.expandUserPath(raw) : raw
    const bridged = options.resolveLocalReadPath ? options.resolveLocalReadPath(expandedRaw) : expandedRaw
    const allowWslUnc = isWslUncPath(bridged)
    const safeExpanded = rejectUnsafePathSyntax(bridged, 'Terminal cwd', { allowWslUnc })
    const candidate = path.resolve(safeExpanded)
    rejectUnsafePathSyntax(candidate, 'Terminal cwd', { allowWslUnc })

    const stat = (options.statSync ?? fs.statSync)(candidate)

    return stat.isDirectory() ? candidate : path.dirname(candidate)
  } catch {
    return options.homeDir
  }
}

export interface DisposableLike {
  dispose?: () => void
}

export interface PtyLike {
  pid: number
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: (signal?: string) => void
  pause?: () => void
  resume?: () => void
  onData: (listener: (data: string) => void) => DisposableLike | void
  onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => DisposableLike | void
}

export interface TerminalDataBatcherOptions {
  flushIntervalMs?: number
  highWaterChars?: number
  lowWaterChars?: number
  maxFlushChars?: number
  onFlush: (chunk: string) => void
  onPause?: () => void
  onResume?: () => void
}

export interface TerminalDataBatcher {
  push: (chunk: string) => void
  flushAll: () => void
  dispose: () => void
  bufferedLength: () => number
  isPaused: () => boolean
}

export interface TerminalSessionMeta {
  sshScope?: string
  remoteCwd?: string
  [key: string]: unknown
}

export interface TerminalSessionRecord {
  id: string
  pty: PtyLike
  webContentsId: number
  sshScope?: string
  remoteCwd?: string
}

export interface TerminalSessionManagerDeps {
  makeId?: () => string
  flushIntervalMs?: number
  highWaterChars?: number
  lowWaterChars?: number
  maxFlushChars?: number
  /**
   * Optional OS process-tree terminator invoked BEFORE `pty.kill()`.
   * On Windows ConPTY, `node-pty`'s `kill()` enumerates console children
   * asynchronously and can miss grandchildren on tab close or `before-quit`.
   * `sync: true` is passed from `disposeAll()` during app shutdown.
   *
   * When `sync` is false, implementations performing async tree teardown
   * (e.g. `execFile('taskkill', ...)`) should invoke `options.onComplete()`
   * when done and return `true` (or return a Promise) so `pty.kill()` waits
   * for tree teardown with a bounded fallback timer.
   */
  killProcessTree?: (
    pid: number,
    options?: { sync?: boolean; onComplete?: () => void }
  ) => boolean | Promise<void> | void
  /** Fallback delay before forcing `pty.kill()` if async tree kill hangs. */
  killProcessTreeTimeoutMs?: number
}

export interface StartTerminalOptions<TTarget, TResult> {
  id?: string
  sender: SenderLike
  resolveTarget: () => Promise<TTarget>
  spawnPty: (target: TTarget) => {
    pty: PtyLike
    result: TResult
    meta?: TerminalSessionMeta
  }
}

export interface TerminalSessionManager {
  start: <TTarget, TResult>(options: StartTerminalOptions<TTarget, TResult>) => Promise<TResult>
  write: (id: string, data: unknown) => boolean
  resize: (id: string, size: unknown) => boolean
  dispose: (id: string) => boolean
  disposeBySshScope: (scope: string) => void
  disposeAll: () => void
  get: (id: string) => TerminalSessionRecord | undefined
  has: (id: string) => boolean
  size: () => number
  activeSenderCount: () => number
}

interface InternalSession extends TerminalSessionRecord {
  disposed: boolean
  batcher: TerminalDataBatcher
  dataDisposable?: DisposableLike
  exitDisposable?: DisposableLike
}

export function terminalChannel(id: string, suffix: string): string {
  return `hermes:terminal:${id}:${suffix}`
}

export function clampTerminalDimension(
  value: unknown,
  fallback: number,
  min = TERMINAL_MIN_COLS,
  max = TERMINAL_MAX_COLS
): number {
  let num: number

  if (typeof value === 'number') {
    num = value
  } else if (typeof value === 'string') {
    const trimmed = value.trim()

    if (!trimmed) {
      return fallback
    }

    num = Number(trimmed)
  } else {
    return fallback
  }

  if (!Number.isFinite(num)) {
    return fallback
  }

  return Math.min(max, Math.max(min, Math.trunc(num)))
}

export function normalizeTerminalSize(size: unknown): { cols: number; rows: number } {
  const record = size && typeof size === 'object' ? (size as { cols?: unknown; rows?: unknown }) : {}

  return {
    cols: clampTerminalDimension(record.cols, TERMINAL_DEFAULT_COLS, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
    rows: clampTerminalDimension(record.rows, TERMINAL_DEFAULT_ROWS, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS)
  }
}

function sliceSurrogateSafe(text: string, maxChars: number): [string, string] {
  if (text.length <= maxChars) {
    return [text, '']
  }

  let end = Math.max(1, maxChars)

  if (end < text.length) {
    const code = text.charCodeAt(end - 1)

    if (code >= 0xd800 && code <= 0xdbff) {
      end = end > 1 ? end - 1 : Math.min(text.length, 2)
    }
  }

  return [text.slice(0, end), text.slice(end)]
}

export function createTerminalDataBatcher(options: TerminalDataBatcherOptions): TerminalDataBatcher {
  const flushIntervalMs = options.flushIntervalMs ?? TERMINAL_BATCH_INTERVAL_MS
  const highWaterChars = options.highWaterChars ?? TERMINAL_HIGH_WATER_CHARS
  const lowWaterChars = options.lowWaterChars ?? TERMINAL_LOW_WATER_CHARS
  const maxFlushChars = options.maxFlushChars ?? TERMINAL_MAX_FLUSH_CHARS

  let queue: string[] = []
  let bufferedChars = 0
  let paused = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const drainNextSlice = (limit: number): string => {
    const parts: string[] = []
    let remaining = limit

    while (queue.length > 0 && remaining > 0) {
      const head = queue[0]

      if (head.length <= remaining) {
        parts.push(head)
        queue.shift()
        bufferedChars -= head.length
        remaining -= head.length
      } else {
        const [slice, rest] = sliceSurrogateSafe(head, remaining)

        parts.push(slice)
        queue[0] = rest
        bufferedChars -= slice.length

        break
      }
    }

    return parts.join('')
  }

  const schedule = (): void => {
    if (disposed || timer !== null || bufferedChars === 0) {
      return
    }

    timer = setTimeout(() => {
      timer = null

      if (disposed || bufferedChars === 0) {
        return
      }

      const slice = drainNextSlice(maxFlushChars)

      if (slice) {
        options.onFlush(slice)
      }

      if (disposed) {
        return
      }

      if (paused && bufferedChars <= lowWaterChars) {
        paused = false
        options.onResume?.()
      }

      if (bufferedChars > 0) {
        schedule()
      }
    }, flushIntervalMs)
  }

  return {
    bufferedLength(): number {
      return bufferedChars
    },

    dispose(): void {
      disposed = true

      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }

      queue = []
      bufferedChars = 0
      paused = false
    },

    flushAll(): void {
      if (disposed) {
        return
      }

      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }

      if (bufferedChars === 0) {
        return
      }

      const payload = queue.join('')

      queue = []
      bufferedChars = 0
      options.onFlush(payload)
    },

    isPaused(): boolean {
      return paused
    },

    push(chunk: string): void {
      if (disposed || !chunk) {
        return
      }

      queue.push(chunk)
      bufferedChars += chunk.length

      if (!paused && bufferedChars >= highWaterChars) {
        paused = true
        options.onPause?.()
      }

      schedule()
    }
  }
}

export function createTerminalSessionManager(deps: TerminalSessionManagerDeps = {}): TerminalSessionManager {
  const makeId = deps.makeId ?? (() => crypto.randomUUID())
  const treeKillTimeoutMs = deps.killProcessTreeTimeoutMs ?? TERMINAL_TREE_KILL_FALLBACK_MS
  const sessions = new Map<string, InternalSession>()
  const pendingIds = new Set<string>()
  const cancelledPendingIds = new Set<string>()

  const killPtyWithTree = (pty: PtyLike, sync: boolean): void => {
    let ptyKilled = false
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null

    const killPtyOnce = (): void => {
      if (ptyKilled) {
        return
      }

      ptyKilled = true

      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }

      try {
        pty.kill()
      } catch {
        // Process may already be gone.
      }
    }

    if (deps.killProcessTree && Number.isInteger(pty.pid) && pty.pid > 0) {
      if (sync) {
        try {
          deps.killProcessTree(pty.pid, { sync: true })
        } catch {
          // Best-effort tree cleanup; fall through to pty.kill().
        }

        killPtyOnce()

        return
      }

      try {
        const outcome = deps.killProcessTree(pty.pid, { onComplete: killPtyOnce, sync: false })

        if (outcome === true) {
          if (!ptyKilled) {
            fallbackTimer = setTimeout(killPtyOnce, treeKillTimeoutMs)
            fallbackTimer.unref?.()
          }

          return
        }

        if (outcome && typeof (outcome as Promise<void>).then === 'function') {
          if (!ptyKilled) {
            fallbackTimer = setTimeout(killPtyOnce, treeKillTimeoutMs)
            fallbackTimer.unref?.()
            void (outcome as Promise<void>).then(killPtyOnce, killPtyOnce)
          }

          return
        }
      } catch {
        // Best-effort tree cleanup; fall through to pty.kill().
      }
    }

    killPtyOnce()
  }

  const disposeSession = (id: string, sync = false): boolean => {
    if (pendingIds.has(id)) {
      cancelledPendingIds.add(id)
    }

    const session = sessions.get(id)

    if (!session || session.disposed) {
      return false
    }

    session.disposed = true
    sessions.delete(id)
    senderLifecycle.detach(session.webContentsId, id)
    session.batcher.dispose()

    try {
      session.dataDisposable?.dispose?.()
    } catch {
      // Ignore disposal errors on exited PTYs.
    }

    try {
      session.exitDisposable?.dispose?.()
    } catch {
      // Ignore disposal errors on exited PTYs.
    }

    killPtyWithTree(session.pty, sync)

    return true
  }

  const dispose = (id: string): boolean => disposeSession(id, false)

  const senderLifecycle = createSenderLifecycleRegistry(id => {
    disposeSession(id, false)
  })

  return {
    activeSenderCount(): number {
      return senderLifecycle.activeSenderCount()
    },

    dispose,

    disposeAll(): void {
      for (const id of pendingIds) {
        cancelledPendingIds.add(id)
      }

      for (const id of [...sessions.keys()]) {
        disposeSession(id, true)
      }
    },

    disposeBySshScope(scope: string): void {
      for (const [id, session] of [...sessions.entries()]) {
        if (session.sshScope === scope) {
          disposeSession(id, false)
        }
      }
    },

    get(id: string): TerminalSessionRecord | undefined {
      return sessions.get(id)
    },

    has(id: string): boolean {
      return sessions.has(id) || pendingIds.has(id)
    },

    resize(id: string, size: unknown): boolean {
      const session = sessions.get(id)

      if (!session || session.disposed) {
        return false
      }

      const { cols, rows } = normalizeTerminalSize(size)

      try {
        session.pty.resize(cols, rows)

        return true
      } catch {
        return false
      }
    },

    size(): number {
      return sessions.size
    },

    async start<TTarget, TResult>({
      id: explicitId,
      resolveTarget,
      sender,
      spawnPty
    }: StartTerminalOptions<TTarget, TResult>): Promise<TResult> {
      const id = explicitId ?? makeId()

      if (pendingIds.has(id)) {
        throw new Error(`Terminal start cancelled: session "${id}" is already starting`)
      }

      const guard = senderLifecycle.acquire(sender)

      if (!guard) {
        throw new Error('Terminal start cancelled: sender destroyed')
      }

      pendingIds.add(id)
      cancelledPendingIds.delete(id)

      try {
        const target = await resolveTarget()

        if (guard.isStale() || cancelledPendingIds.has(id)) {
          throw new Error('Terminal start cancelled: sender closed or navigated')
        }

        const { meta, pty, result } = spawnPty(target)

        if (guard.isStale() || cancelledPendingIds.has(id)) {
          killPtyWithTree(pty, false)

          throw new Error('Terminal start cancelled: sender closed or navigated')
        }

        // Never leak a previous PTY if an explicit ID collided with an active session.
        if (sessions.has(id)) {
          disposeSession(id, false)
        }

        const batcher = createTerminalDataBatcher({
          flushIntervalMs: deps.flushIntervalMs,
          highWaterChars: deps.highWaterChars,
          lowWaterChars: deps.lowWaterChars,
          maxFlushChars: deps.maxFlushChars,
          onFlush: chunk => {
            if (sender.isDestroyed()) {
              dispose(id)

              return
            }

            try {
              sender.send(terminalChannel(id, 'data'), chunk)
            } catch {
              dispose(id)
            }
          },
          onPause: () => {
            try {
              pty.pause?.()
            } catch {
              // Ignore pause errors if PTY already exited.
            }
          },
          onResume: () => {
            try {
              pty.resume?.()
            } catch {
              // Ignore resume errors if PTY already exited.
            }
          }
        })

        const session: InternalSession = {
          ...(meta ?? {}),
          batcher,
          disposed: false,
          id,
          pty,
          webContentsId: sender.id
        }

        sessions.set(id, session)
        guard.attach(id)

        session.dataDisposable =
          pty.onData(data => {
            if (!session.disposed) {
              batcher.push(data)
            }
          }) || undefined

        session.exitDisposable =
          pty.onExit(({ exitCode, signal }) => {
            if (session.disposed) {
              return
            }

            session.disposed = true

            if (sessions.get(id) === session) {
              sessions.delete(id)
            }

            senderLifecycle.detach(session.webContentsId, id)

            try {
              session.dataDisposable?.dispose?.()
            } catch {
              // Ignore disposal errors.
            }

            try {
              session.exitDisposable?.dispose?.()
            } catch {
              // Ignore disposal errors.
            }

            // Synchronously flush buffered chunks before emitting exit so the
            // renderer sees all output prior to closing the terminal tab.
            batcher.flushAll()
            batcher.dispose()

            if (!sender.isDestroyed()) {
              try {
                sender.send(terminalChannel(id, 'exit'), { code: exitCode, signal: signal || null })
              } catch {
                // Ignore send errors on closing sender.
              }
            }
          }) || undefined

        return result
      } finally {
        pendingIds.delete(id)
        cancelledPendingIds.delete(id)
        guard.releaseInFlight()
      }
    },

    write(id: string, data: unknown): boolean {
      const session = sessions.get(id)

      if (!session || session.disposed) {
        return false
      }

      try {
        session.pty.write(String(data ?? ''))

        return true
      } catch {
        return false
      }
    }
  }
}
