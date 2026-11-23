import fs from 'node:fs'
import path from 'node:path'

export interface BackendChildLike {
  pid?: number
  killed?: boolean
  exitCode?: number | null
  signalCode?: string | null
  kill?: (signal?: NodeJS.Signals | number) => boolean
}

export interface LockProbeDeps {
  isWindows?: boolean
  openSync?: (filePath: string, flags: string) => number
  closeSync?: (fd: number) => void
}

export interface ReleaseBackendLockDeps extends LockProbeDeps {
  getPrimaryProcess: () => BackendChildLike | null | undefined
  invalidatePrimary?: () => void
  getPoolProcesses: () => Iterable<BackendChildLike | null | undefined>
  stopAllPoolBackends: () => void
  forceKillProcessTree: (pid: number) => void
  waitForBackendExit: (child: BackendChildLike, timeoutMs?: number) => Promise<void>
  log?: (message: string) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
  pollMs?: number
  exitWaitTimeoutMs?: number
}

export function venvLockTargetPaths(updateRoot: string, isWindows = process.platform === 'win32'): string[] {
  const root = String(updateRoot || '')

  if (isWindows) {
    return [path.win32.join(root, 'venv', 'Scripts', 'python.exe'), path.win32.join(root, 'venv', 'Scripts', 'hermes.exe')]
  }

  return [path.posix.join(root, 'venv', 'bin', 'hermes')]
}

export function isExecutableLocked(filePath: string, deps: Omit<LockProbeDeps, 'isWindows'> = {}): boolean {
  const openSync = deps.openSync ?? ((target, flags) => fs.openSync(target, flags))
  const closeSync = deps.closeSync ?? (fd => fs.closeSync(fd))
  let fd: number | undefined

  try {
    fd = openSync(filePath, 'r+')

    return false
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined

    return Boolean(err) && code !== 'ENOENT'
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        void 0
      }
    }
  }
}

export function isAnyVenvExecutableLocked(updateRoot: string, deps: LockProbeDeps = {}): boolean {
  const isWindows = deps.isWindows ?? process.platform === 'win32'

  if (!isWindows) {
    return false
  }

  return venvLockTargetPaths(updateRoot, true).some(target => isExecutableLocked(target, deps))
}

export async function releaseBackendLockWithDeps(
  updateRoot: string,
  tag: string,
  deps: ReleaseBackendLockDeps
): Promise<{ unlocked: boolean }> {
  const isWindows = deps.isWindows ?? process.platform === 'win32'

  if (!isWindows) {
    return { unlocked: true }
  }

  const primaryProcess = deps.getPrimaryProcess() ?? null
  const poolProcesses = [...deps.getPoolProcesses()].filter((proc): proc is BackendChildLike => Boolean(proc))
  const trackedChildren: BackendChildLike[] = []
  const pids = new Set<number>()

  if (primaryProcess) {
    trackedChildren.push(primaryProcess)

    if (Number.isInteger(primaryProcess.pid) && (primaryProcess.pid as number) > 0) {
      pids.add(primaryProcess.pid as number)
    }
  }

  for (const proc of poolProcesses) {
    trackedChildren.push(proc)

    if (Number.isInteger(proc.pid) && (proc.pid as number) > 0) {
      pids.add(proc.pid as number)
    }
  }

  deps.invalidatePrimary?.()

  for (const pid of pids) {
    deps.forceKillProcessTree(pid)
  }

  if (primaryProcess && !primaryProcess.killed) {
    try {
      primaryProcess.kill?.('SIGTERM')
    } catch {
      void 0
    }
  }

  deps.stopAllPoolBackends()

  const exitWaitTimeoutMs = deps.exitWaitTimeoutMs ?? 3000

  if (trackedChildren.length > 0) {
    await Promise.allSettled(trackedChildren.map(child => deps.waitForBackendExit(child, exitWaitTimeoutMs)))
  }

  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const timeoutMs = deps.timeoutMs ?? 15_000
  const pollMs = deps.pollMs ?? 300
  const deadlineMs = now() + timeoutMs

  do {
    if (!isAnyVenvExecutableLocked(updateRoot, { closeSync: deps.closeSync, isWindows: true, openSync: deps.openSync })) {
      deps.log?.(`[${tag}] venv executables unlocked; safe to proceed`)

      return { unlocked: true }
    }

    if (now() >= deadlineMs) {
      break
    }

    const stragglerPids = new Set<number>()
    const currentPrimary = deps.getPrimaryProcess()

    if (currentPrimary && Number.isInteger(currentPrimary.pid) && (currentPrimary.pid as number) > 0) {
      stragglerPids.add(currentPrimary.pid as number)
    }

    for (const proc of deps.getPoolProcesses()) {
      if (proc && Number.isInteger(proc.pid) && (proc.pid as number) > 0) {
        stragglerPids.add(proc.pid as number)
      }
    }

    for (const pid of stragglerPids) {
      deps.forceKillProcessTree(pid)
    }

    await sleep(pollMs)
  } while (now() < deadlineMs)

  deps.log?.(
    `[${tag}] venv executables still locked after ${Math.round(timeoutMs / 1000)}s; aborting hand-off (something outside this app holds the venv)`
  )

  return { unlocked: false }
}
