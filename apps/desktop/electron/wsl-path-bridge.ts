import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'

// Bridges WSL/POSIX paths into forms the *Windows host* can open, for the case
// where the desktop UI runs on Windows and the gateway runs inside WSL (remote
// mode). Only the Windows-side direction lives here: the native folder dialog's
// defaultPath and the fs read path. The reverse (whatever path the backend
// receives → POSIX) is handled once, gateway-side, in
// hermes_constants.translate_cwd_for_wsl_backend, so it stays picker-agnostic.

const IS_WINDOWS = process.platform === 'win32'
const WIN_DRIVE_RE = /^([A-Za-z]):[\\/]/
// `/mnt/c` and `/mnt/c/...` (drvfs default automount root).
const WSL_MOUNT_RE = /^\/mnt\/([a-z])(?:\/(.*))?$/i
// Explicit WSL UNC prefixes normalized to forward slashes (`//wsl.localhost/...`, `//wsl$/...`).
const WSL_UNC_FORWARD_RE = /^\/\/(wsl\.localhost|wsl\$)(?:\/(.*))?$/i

const WSL_PROBE_RETRY_BACKOFF_MS = 30_000

let cachedDistro: null | string = null
let wslUnavailablePermanent = false
let wslProbeFailedUntil = 0
let cachedUncPrefix: null | string = null

/** True when `filePath` is an explicit Windows WSL UNC share (`\\wsl.localhost\...` or `\\wsl$\...`). */
export function isWslUncPath(filePath: string): boolean {
  const normalized = String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .toLowerCase()

  return normalized.startsWith('//wsl.localhost/') || normalized.startsWith('//wsl$/')
}

/**
 * Pick the default distro from `wsl.exe -l -q` output.
 *
 * `wsl.exe` emits UTF-16LE without a BOM unless `WSL_UTF8=1` (WSL >= 0.64), so
 * older builds leave NUL bytes (or BOM/replacement chars) between characters
 * even when we ask for utf8 — strip them defensively before splitting. The
 * default distro is the first (`*`-marked, decoration removed by `-q`) entry.
 * See microsoft/WSL#4607.
 */
export function parseDefaultDistro(raw: string): null | string {
  return (
    String(raw || '')
      .replace(/[\0\uFEFF\uFFFD]/g, '')
      .split(/\r?\n/)
      .map(line => line.replace(/^\*?\s*/, '').trim())
      .find(Boolean) || null
  )
}

/** Default WSL distro name (cached on success; transient timeouts back off briefly instead of pinning 'Ubuntu'). */
export function resolveDefaultWslDistro(): string {
  if (cachedDistro) {
    return cachedDistro
  }

  if (!IS_WINDOWS) {
    cachedDistro = 'Ubuntu'

    return cachedDistro
  }

  if (wslUnavailablePermanent || Date.now() < wslProbeFailedUntil) {
    return 'Ubuntu'
  }

  try {
    const out = execFileSync('wsl.exe', ['-l', '-q'], {
      encoding: 'utf8',
      env: { ...process.env, WSL_UTF8: '1' },
      timeout: 2000,
      windowsHide: true
    })

    const parsed = parseDefaultDistro(out)

    if (parsed) {
      cachedDistro = parsed

      return cachedDistro
    }

    // Command ran cleanly but reported no distros; back off before re-probing.
    wslProbeFailedUntil = Date.now() + WSL_PROBE_RETRY_BACKOFF_MS

    return 'Ubuntu'
  } catch (error: any) {
    if (error && error.code === 'ENOENT') {
      wslUnavailablePermanent = true
    } else {
      wslProbeFailedUntil = Date.now() + WSL_PROBE_RETRY_BACKOFF_MS
    }

    return 'Ubuntu'
  }
}

// `\\wsl.localhost\<distro>` (Win11 / Win10 >= 21364) with a `\\wsl$\<distro>`
// fallback for older builds. Check the Windows build number first so modern
// Windows never blocks on a 20s+ SMB timeout probing unreachable UNC shares.
function wslUncPrefix(distro: string): string {
  if (cachedUncPrefix) {
    return cachedUncPrefix
  }

  if (!IS_WINDOWS) {
    cachedUncPrefix = '\\\\wsl.localhost'

    return cachedUncPrefix
  }

  const buildMatch = os.release().match(/^\d+\.\d+\.(\d+)/)
  const buildNumber = buildMatch ? Number.parseInt(buildMatch[1], 10) : 0

  if (buildNumber >= 21364) {
    cachedUncPrefix = '\\\\wsl.localhost'

    return cachedUncPrefix
  }

  const modern = `\\\\wsl.localhost\\${distro}`
  const legacy = `\\\\wsl$\\${distro}`

  try {
    if (!fs.existsSync(modern) && fs.existsSync(legacy)) {
      cachedUncPrefix = '\\\\wsl$'

      return cachedUncPrefix
    }
  } catch {
    // Network-path probe failed — prefer the modern form.
  }

  cachedUncPrefix = '\\\\wsl.localhost'

  return cachedUncPrefix
}

function wslUncBase(distro: string): string {
  return `${wslUncPrefix(distro)}\\${distro}`
}

/**
 * A WSL/POSIX path -> a path the Windows host can open: `/mnt/c/...` -> `C:\...`
 * (drvfs mount), explicit `//wsl.localhost/...` or `//wsl$/...` -> `\\wsl.localhost\...`,
 * any other single-leading-slash absolute POSIX path -> `\\wsl.localhost\<distro>\...`.
 * Non-WSL UNC / device paths (`//server/share`, `//?/C:/...`) are NEVER normalized into
 * SMB UNC paths or double-prefixed — they pass through untouched so `rejectUnsafePathSyntax`
 * blocks them cleanly.
 */
export function wslPosixToWindowsAccessible(posixPath: string, distro?: string): string {
  const value = String(posixPath || '').trim()
  const normalized = value.replace(/\\/g, '/')

  if (!normalized.startsWith('/')) {
    return value
  }

  if (normalized.startsWith('//')) {
    const wslUnc = normalized.match(WSL_UNC_FORWARD_RE)

    if (wslUnc) {
      const tail = (wslUnc[2] || '').replace(/\//g, '\\')

      return tail ? `\\\\${wslUnc[1]}\\${tail}` : `\\\\${wslUnc[1]}`
    }

    // Do NOT normalize arbitrary `//server/share` or `//?/...` device paths.
    return value
  }

  const mount = normalized.match(WSL_MOUNT_RE)

  if (mount) {
    const tail = (mount[2] || '').replace(/\//g, '\\')

    return tail ? `${mount[1].toUpperCase()}:\\${tail}` : `${mount[1].toUpperCase()}:\\`
  }

  const relative = normalized.replace(/^\/+/, '').replace(/\//g, '\\')

  return `${wslUncBase(distro ?? resolveDefaultWslDistro())}\\${relative}`
}

/** Native folder dialog `defaultPath`: open a WSL cwd in the Windows picker. */
export function resolvePickerDefaultPath(defaultPath: string | undefined, distro?: string): string | undefined {
  if (!defaultPath) {
    return undefined
  }

  const value = String(defaultPath).trim()

  if (!value.startsWith('/') || WIN_DRIVE_RE.test(value)) {
    return defaultPath
  }

  if (value.startsWith('//') && !isWslUncPath(value)) {
    return defaultPath
  }

  return wslPosixToWindowsAccessible(value, distro)
}

/** fs read path: on Windows, make a WSL cwd readable via its UNC / drive form. */
export function resolveLocalReadPath(dirPath: string, distro?: string): string {
  const value = String(dirPath || '').trim()

  if (!IS_WINDOWS || !value.startsWith('/') || WIN_DRIVE_RE.test(value)) {
    return value
  }

  if (value.startsWith('//') && !isWslUncPath(value)) {
    return value
  }

  return wslPosixToWindowsAccessible(value, distro)
}
