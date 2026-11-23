import fs from 'node:fs'
import path from 'node:path'

export interface SingleInstanceOptions {
  userDataOverride?: string
  resolvePath?: (targetPath: string) => string
  mkdirSync?: (targetPath: string, options: { recursive: boolean }) => unknown
  setUserDataPath: (resolvedPath: string) => void
  requestSingleInstanceLock: () => boolean
  exit: (code: number) => void
}

/**
 * Apply any `HERMES_DESKTOP_USER_DATA_DIR` override first so isolated instances
 * acquire their own single-instance lock, then request the lock immediately
 * before any startup side effects (Windows sandbox marker/icacls, GPU/CDP
 * switches, crash forensics, etc.). On lock miss, terminate immediately with
 * `app.exit(0)` instead of `app.quit()` so `before-quit` never runs in a
 * secondary process.
 */
export function acquireSingleInstanceOrExit(options: SingleInstanceOptions): boolean {
  const override = String(options.userDataOverride || '').trim()

  if (override) {
    const resolvePath = options.resolvePath ?? path.resolve
    const mkdirSync = options.mkdirSync ?? fs.mkdirSync
    const resolvedUserData = resolvePath(override)

    mkdirSync(resolvedUserData, { recursive: true })
    options.setUserDataPath(resolvedUserData)
  }

  const gotLock = options.requestSingleInstanceLock()

  if (!gotLock) {
    options.exit(0)

    return false
  }

  return true
}
