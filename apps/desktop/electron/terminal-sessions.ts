import crypto from 'node:crypto'

import { createSenderLifecycleRegistry, type SenderLike } from './sender-lifecycle'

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
   */
  killProcessTree?: (pid: number, options?: { sync?: boolean }) => void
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
  const sessions = new Map<string, InternalSession>()

  const killPtyWithTree = (pty: PtyLike, sync: boolean): void => {
    if (deps.killProcessTree && Number.isInteger(pty.pid) && pty.pid > 0) {
      try {
        deps.killProcessTree(pty.pid, { sync })
      } catch {
        // Best-effort tree cleanup; fall through to pty.kill().
      }
    }

    try {
      pty.kill()
    } catch {
      // Process may already be gone.
    }
  }

  const disposeSession = (id: string, sync = false): boolean => {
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
      const guard = senderLifecycle.acquire(sender)

      if (!guard) {
        throw new Error('Terminal start cancelled: sender destroyed')
      }

      try {
        const target = await resolveTarget()

        if (guard.isStale()) {
          throw new Error('Terminal start cancelled: sender closed or navigated')
        }

        const id = explicitId ?? makeId()
        const { meta, pty, result } = spawnPty(target)

        if (guard.isStale()) {
          killPtyWithTree(pty, false)

          throw new Error('Terminal start cancelled: sender closed or navigated')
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
          sessions.delete(id)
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
