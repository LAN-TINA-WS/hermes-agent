import fs from 'node:fs'
import path from 'node:path'

import { resolveRequestedPathForIpc } from './hardening'
import { isWslUncPath, resolveLocalReadPath } from './wsl-path-bridge'

const GIT_ROOT_CACHE_TTL_MS = 10_000
const GIT_ROOT_CACHE_MAX_ENTRIES = 256
const gitRootCache = new Map<string, { root: string | null; cachedAt: number }>()

function readGitRootCache(key: string): string | null | undefined {
  const entry = gitRootCache.get(key)

  if (!entry) {
    return undefined
  }

  if (Date.now() - entry.cachedAt >= GIT_ROOT_CACHE_TTL_MS) {
    gitRootCache.delete(key)

    return undefined
  }

  // Refresh recency for LRU eviction.
  gitRootCache.delete(key)
  gitRootCache.set(key, entry)

  return entry.root
}

function writeGitRootCache(key: string, root: string | null): void {
  if (gitRootCache.has(key)) {
    gitRootCache.delete(key)
  } else if (gitRootCache.size >= GIT_ROOT_CACHE_MAX_ENTRIES) {
    const oldest = gitRootCache.keys().next().value

    if (oldest !== undefined) {
      gitRootCache.delete(oldest)
    }
  }

  gitRootCache.set(key, { root, cachedAt: Date.now() })
}

function clearGitRootCache(): void {
  gitRootCache.clear()
}

function findGitRoot(start, fsImpl = fs) {
  let dir = start

  for (let i = 0; i < 50; i += 1) {
    try {
      if (fsImpl.existsSync(path.join(dir, '.git'))) {
        return dir
      }
    } catch {
      return null
    }

    const parent = path.dirname(dir)

    if (parent === dir) {
      return null
    }

    dir = parent
  }

  return null
}

async function findGitRootAsync(start: string, fsImpl = fs): Promise<string | null> {
  const useCache = fsImpl === fs

  if (useCache) {
    const cached = readGitRootCache(start)

    if (cached !== undefined) {
      return cached
    }
  }

  let dir = start
  let found: string | null = null

  for (let i = 0; i < 50; i += 1) {
    try {
      await fsImpl.promises.access(path.join(dir, '.git'))
      found = dir

      break
    } catch {
      // Not a git root (or unreadable) — walk upward.
    }

    const parent = path.dirname(dir)

    if (parent === dir) {
      break
    }

    dir = parent
  }

  if (useCache) {
    writeGitRootCache(start, found)
  }

  return found
}

async function gitRootForIpc(startPath, options: { fs?: typeof fs } = {}) {
  const fsImpl = options.fs || fs
  let resolved

  try {
    const readPath = resolveLocalReadPath(String(startPath ?? ''))
    resolved = resolveRequestedPathForIpc(readPath, { allowWslUnc: isWslUncPath(readPath), purpose: 'Git root' })
  } catch {
    return null
  }

  const useCache = fsImpl === fs

  if (useCache) {
    const cached = readGitRootCache(resolved)

    if (cached !== undefined) {
      return cached
    }
  }

  let start = resolved

  try {
    const stat = await fsImpl.promises.stat(resolved)
    start = stat.isDirectory() ? resolved : path.dirname(resolved)
  } catch {
    start = resolved
  }

  const root = await findGitRootAsync(start, fsImpl)

  if (useCache && resolved !== start) {
    writeGitRootCache(resolved, root)
  }

  return root
}

export { clearGitRootCache, findGitRoot, findGitRootAsync, gitRootForIpc }
