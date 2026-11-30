import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { createSenderLifecycleRegistry, type SenderLike } from './sender-lifecycle'

export const PREVIEW_WATCH_DEBOUNCE_MS = 120

export interface FSWatcherLike {
  on: (event: string, listener: (...args: unknown[]) => void) => unknown
  close: () => void
}

export interface PreviewWatcherRegistryDeps {
  fsWatch?: (
    watchPath: string,
    listener: (eventType: string, filename: string | Buffer | null) => void
  ) => FSWatcherLike
  fileExists?: (filePath: string) => boolean
  statSync?: (targetPath: string) => { isDirectory: () => boolean }
  debounceMs?: number
  makeId?: () => string
  platform?: NodeJS.Platform
  onError?: (error: unknown, watchPath: string) => void
}

interface WatcherEntry {
  senderId: number
  close: () => void
}

export interface PreviewWatcherRegistry {
  watchFile: (options: {
    sender: SenderLike
    resolveFilePath: () => Promise<string>
    urlFromPath: (filePath: string) => string
  }) => Promise<{ id: string; path: string }>
  watchDirectory: (options: {
    sender: SenderLike
    dirPath: string
    urlFromPath: (dirPath: string) => string
  }) => { id: string; path: string }
  stop: (id: string) => boolean
  stopForSender: (senderId: number) => void
  closeAll: () => void
  size: () => number
  activeSenderCount: () => number
}

export function createPreviewWatcherRegistry(deps: PreviewWatcherRegistryDeps = {}): PreviewWatcherRegistry {
  const fsWatch =
    deps.fsWatch ??
    ((watchPath, listener) => fs.watch(watchPath, listener as fs.WatchListener<string>) as unknown as FSWatcherLike)

  const fileExists = deps.fileExists ?? (filePath => fs.existsSync(filePath))
  const statSync = deps.statSync ?? (targetPath => fs.statSync(targetPath))
  const debounceMs = deps.debounceMs ?? PREVIEW_WATCH_DEBOUNCE_MS
  const makeId = deps.makeId ?? (() => crypto.randomBytes(12).toString('base64url'))
  const platform = deps.platform ?? process.platform
  const watchers = new Map<string, WatcherEntry>()

  const stop = (id: string): boolean => {
    const entry = watchers.get(id)

    if (!entry) {
      return false
    }

    watchers.delete(id)
    senderLifecycle.detach(entry.senderId, id)
    entry.close()

    return true
  }

  const senderLifecycle = createSenderLifecycleRegistry(id => {
    stop(id)
  })

  return {
    activeSenderCount(): number {
      return senderLifecycle.activeSenderCount()
    },

    closeAll(): void {
      for (const id of [...watchers.keys()]) {
        stop(id)
      }
    },

    size(): number {
      return watchers.size
    },

    stop,

    stopForSender(senderId: number): void {
      senderLifecycle.cleanupSender(senderId)
    },

    watchDirectory({ dirPath, sender, urlFromPath }): { id: string; path: string } {
      const watchDir = path.resolve(String(dirPath || ''))

      let isDir = false

      try {
        isDir = statSync(watchDir).isDirectory()
      } catch {
        isDir = false
      }

      if (!isDir) {
        throw new Error(`Not a directory: ${watchDir}`)
      }

      const guard = senderLifecycle.acquire(sender)

      if (!guard) {
        throw new Error('Directory watch cancelled: sender destroyed')
      }

      const id = makeId()
      let timer: ReturnType<typeof setTimeout> | null = null
      let closed = false

      try {
        const watcher = fsWatch(watchDir, () => {
          if (closed) {
            return
          }

          if (timer) {
            clearTimeout(timer)
          }

          timer = setTimeout(() => {
            timer = null

            if (closed || sender.isDestroyed()) {
              return
            }

            try {
              sender.send('hermes:preview-file-changed', { id, path: watchDir, url: urlFromPath(watchDir) })
            } catch {
              stop(id)
            }
          }, debounceMs)
        })

        watcher.on('error', error => {
          deps.onError?.(error, watchDir)
          stop(id)
        })

        watchers.set(id, {
          close: () => {
            closed = true

            if (timer) {
              clearTimeout(timer)
              timer = null
            }

            try {
              watcher.close()
            } catch {
              // Best-effort close on error/shutdown.
            }
          },
          senderId: sender.id
        })
        guard.attach(id)

        return { id, path: watchDir }
      } finally {
        guard.releaseInFlight()
      }
    },

    async watchFile({ resolveFilePath, sender, urlFromPath }): Promise<{ id: string; path: string }> {
      const guard = senderLifecycle.acquire(sender)

      if (!guard) {
        throw new Error('Preview watch cancelled: sender destroyed')
      }

      try {
        const filePath = await resolveFilePath()

        if (guard.isStale()) {
          throw new Error('Preview watch cancelled: sender closed or navigated')
        }

        const watchDir = path.dirname(filePath)
        const targetName = path.basename(filePath)
        const id = makeId()
        let timer: ReturnType<typeof setTimeout> | null = null
        let closed = false

        const watcher = fsWatch(watchDir, (_eventType, filename) => {
          if (closed) {
            return
          }

          const changedName = filename ? path.basename(String(filename)) : ''
          const nameMatches =
            !changedName ||
            (platform === 'win32'
              ? changedName.toLowerCase() === targetName.toLowerCase()
              : changedName === targetName)

          if (!nameMatches) {
            return
          }

          if (timer) {
            clearTimeout(timer)
          }

          timer = setTimeout(() => {
            timer = null

            if (closed || sender.isDestroyed()) {
              return
            }

            const exists = fileExists(filePath)

            try {
              sender.send(
                'hermes:preview-file-changed',
                exists
                  ? { id, path: filePath, url: urlFromPath(filePath) }
                  : { deleted: true, id, path: filePath, url: urlFromPath(filePath) }
              )
            } catch {
              stop(id)
            }
          }, debounceMs)
        })

        watcher.on('error', error => {
          deps.onError?.(error, watchDir)
          stop(id)
        })

        if (guard.isStale()) {
          closed = true

          try {
            watcher.close()
          } catch {
            // Best-effort cleanup.
          }

          throw new Error('Preview watch cancelled: sender closed or navigated')
        }

        watchers.set(id, {
          close: () => {
            closed = true

            if (timer) {
              clearTimeout(timer)
              timer = null
            }

            try {
              watcher.close()
            } catch {
              // Best-effort close on error/shutdown.
            }
          },
          senderId: sender.id
        })
        guard.attach(id)

        return { id, path: filePath }
      } finally {
        guard.releaseInFlight()
      }
    }
  }
}
