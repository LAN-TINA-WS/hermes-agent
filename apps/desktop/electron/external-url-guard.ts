import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  '.action',
  '.app',
  '.appimage',
  '.application',
  '.appref-ms',
  '.bash',
  '.bat',
  '.cmd',
  '.com',
  '.command',
  '.cpl',
  '.csh',
  '.desktop',
  '.dmg',
  '.exe',
  '.gadget',
  '.hta',
  '.inf',
  '.jar',
  '.js',
  '.jse',
  '.ksh',
  '.lnk',
  '.msc',
  '.msi',
  '.msp',
  '.mst',
  '.pif',
  '.pkg',
  '.ps1',
  '.psd1',
  '.psm1',
  '.reg',
  '.run',
  '.scr',
  '.settingcontent-ms',
  '.sh',
  '.url',
  '.vbe',
  '.vbs',
  '.workflow',
  '.wsf',
  '.wsh',
  '.zsh'
])

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const ALLOWED_WEBVIEW_PROTOCOLS = new Set(['http:', 'https:'])

export interface WslExternalCommand {
  command: string
  args: string[]
}

/**
 * Build a shell-free Windows host launcher for WSL `openExternalUrl`.
 * Never invokes `cmd.exe /c start`, which treats `&`, `|`, `^`, `%`, `!`
 * inside query strings / fragments as shell metacharacters (RCE + URL truncation).
 */
export function buildWslOpenExternalCommand(rawUrl: string): WslExternalCommand | null {
  const raw = String(rawUrl || '').trim()

  if (!raw || /[\r\n\0]/.test(raw)) {
    return null
  }

  let parsed: URL

  try {
    parsed = new URL(raw)
  } catch {
    return null
  }

  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return null
  }

  return {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', parsed.toString()]
  }
}

export function isUncFileUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'file:') {
    return false
  }

  const host = String(parsed.hostname || '')
    .trim()
    .toLowerCase()

  return host.length > 0 && host !== 'localhost'
}

export function isUncPath(filePath: string): boolean {
  const raw = String(filePath || '').trim()

  return raw.startsWith('\\\\') || raw.startsWith('//')
}

export function isExecutableFilePath(filePath: string): boolean {
  // Strip Windows NTFS alternate data stream suffixes (`::$DATA`) and trailing
  // dots/spaces that ShellExecuteW ignores when matching extensions.
  const trimmed = String(filePath || '').trim()

  if (!trimmed) {
    return false
  }

  const normalized = trimmed.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  const rawBase = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized.replace(/^[A-Za-z]:/, '')
  const cleaned = rawBase.replace(/:.*$/, '').replace(/[. ]+$/, '')

  if (!cleaned) {
    return false
  }

  const ext = path.extname(cleaned).toLowerCase()

  return Boolean(ext) && BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)
}

export type FileUrlOpenDecision =
  | { action: 'open'; localPath: string }
  | { action: 'reveal'; localPath: string; reason: 'executable-extension' }
  | { action: 'deny'; reason: 'invalid-url' | 'not-file' | 'unc-host' | 'unc-path' | 'invalid-path' }

export function classifyFileUrlOpen(rawUrl: string, resolvePath: (fileUrl: string) => string): FileUrlOpenDecision {
  const raw = String(rawUrl || '').trim()

  if (!raw) {
    return { action: 'deny', reason: 'invalid-url' }
  }

  let parsed: URL

  try {
    parsed = new URL(raw)
  } catch {
    return { action: 'deny', reason: 'invalid-url' }
  }

  if (parsed.protocol !== 'file:') {
    return { action: 'deny', reason: 'not-file' }
  }

  if (isUncFileUrl(parsed)) {
    return { action: 'deny', reason: 'unc-host' }
  }

  let localPath: string

  try {
    localPath = resolvePath(parsed.toString())
  } catch {
    return { action: 'deny', reason: 'invalid-path' }
  }

  if (isUncPath(localPath)) {
    return { action: 'deny', reason: 'unc-path' }
  }

  if (isExecutableFilePath(localPath)) {
    return { action: 'reveal', localPath, reason: 'executable-extension' }
  }

  return { action: 'open', localPath }
}

export interface WindowNavigationGuardOptions {
  devServer?: string | null
  rendererIndexPath?: string | null
  platform?: NodeJS.Platform
}

function normalizePathForCompare(targetPath: string, platform: NodeJS.Platform): string {
  const normalized = platform === 'win32' ? path.win32.resolve(targetPath) : path.posix.resolve(targetPath)

  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

export function isAllowedWindowNavigation(targetUrl: string, options: WindowNavigationGuardOptions): boolean {
  const raw = String(targetUrl || '').trim()

  if (!raw) {
    return false
  }

  let parsedTarget: URL

  try {
    parsedTarget = new URL(raw)
  } catch {
    return false
  }

  const devServer = String(options.devServer || '').trim()

  if (devServer) {
    let parsedDev: URL

    try {
      parsedDev = new URL(devServer)
    } catch {
      return false
    }

    return parsedTarget.protocol === parsedDev.protocol && parsedTarget.origin === parsedDev.origin
  }

  const indexPath = String(options.rendererIndexPath || '').trim()

  if (!indexPath || parsedTarget.protocol !== 'file:' || isUncFileUrl(parsedTarget)) {
    return false
  }

  const platform = options.platform ?? process.platform

  try {
    const targetPath = fileURLToPath(parsedTarget, { windows: platform === 'win32' })

    if (isUncPath(targetPath)) {
      return false
    }

    return normalizePathForCompare(targetPath, platform) === normalizePathForCompare(indexPath, platform)
  } catch {
    return false
  }
}

export interface WebviewAttachEventLike {
  preventDefault: () => void
}

export function sanitizeWebviewAttachment(
  event: WebviewAttachEventLike,
  webPreferences: Record<string, any> | null | undefined,
  params: { src?: string } | null | undefined
): boolean {
  if (webPreferences && typeof webPreferences === 'object') {
    delete webPreferences.preload
    delete webPreferences.enableBlinkFeatures
    webPreferences.nodeIntegration = false
    webPreferences.nodeIntegrationInSubFrames = false
    webPreferences.contextIsolation = true
    webPreferences.webSecurity = true
    webPreferences.allowRunningInsecureContent = false
    webPreferences.experimentalFeatures = false
    webPreferences.sandbox = true
  }

  const src = String(params?.src || '').trim()

  if (!src) {
    event.preventDefault()

    return false
  }

  try {
    const parsed = new URL(src)

    if (!ALLOWED_WEBVIEW_PROTOCOLS.has(parsed.protocol)) {
      event.preventDefault()

      return false
    }
  } catch {
    event.preventDefault()

    return false
  }

  return true
}

export interface PermissionWebContentsLike {
  getType?: () => string
  getURL?: () => string
  isDestroyed?: () => boolean
}

export interface PermissionDetailsLike {
  embeddingOrigin?: string
  isMainFrame?: boolean
  mediaType?: string
  mediaTypes?: string[]
  requestingUrl?: string
  securityOrigin?: string
}

function isAllowedPermissionOrigin(originRaw: string, options: WindowNavigationGuardOptions): boolean {
  const raw = String(originRaw || '').trim()

  if (!raw) {
    return true
  }

  const devServer = String(options.devServer || '').trim()

  if (devServer) {
    try {
      const expected = new URL(devServer)
      const actual = new URL(raw)

      return actual.protocol === expected.protocol && actual.origin === expected.origin
    } catch {
      return false
    }
  }

  // Packaged renderer loads from `file://` (matching `rendererIndexPath`).
  // Chromium reports the security/requesting origin for `file://` main frames
  // as `'file://'`, `'file:///'`, or `'null'`. Reject any non-file origin (e.g.
  // `http://`, `https://`, `data:`, `blob:`) and validate full `file://` URLs.
  if (raw === 'file://' || raw === 'file:///' || raw === 'null') {
    return true
  }

  if (/^file:/i.test(raw)) {
    return isAllowedWindowNavigation(raw, options)
  }

  return false
}

export function isTrustedRendererPermissionContext(
  webContents: PermissionWebContentsLike | null | undefined,
  options: WindowNavigationGuardOptions & {
    details?: PermissionDetailsLike | null
    requestingOrigin?: string | null
  }
): boolean {
  if (!webContents || webContents.isDestroyed?.()) {
    return false
  }

  if (typeof webContents.getType === 'function' && webContents.getType() === 'webview') {
    return false
  }

  const details = options.details ?? null

  if (details?.isMainFrame === false) {
    return false
  }

  const wcUrl = typeof webContents.getURL === 'function' ? String(webContents.getURL() || '').trim() : ''

  if (!wcUrl || !isAllowedWindowNavigation(wcUrl, options)) {
    return false
  }

  const requestingUrl = typeof details?.requestingUrl === 'string' ? details.requestingUrl.trim() : ''

  if (requestingUrl && !isAllowedWindowNavigation(requestingUrl, options)) {
    return false
  }

  for (const candidateOrigin of [options.requestingOrigin, details?.securityOrigin, details?.embeddingOrigin]) {
    if (typeof candidateOrigin === 'string' && candidateOrigin.trim()) {
      if (!isAllowedPermissionOrigin(candidateOrigin, options)) {
        return false
      }
    }
  }

  return true
}

export function isMediaCapturePermissionKind(permission: string, details?: PermissionDetailsLike | null): boolean {
  if (permission === 'audioCapture' || permission === 'videoCapture') {
    return true
  }

  if (permission !== 'media') {
    return false
  }

  const mediaTypes = details?.mediaTypes

  // Windows: mediaTypes is often empty for a capture request. Don't deny on
  // missing metadata once the requesting renderer context is trusted.
  if (!Array.isArray(mediaTypes) || mediaTypes.length === 0) {
    return true
  }

  return mediaTypes.includes('audio') || mediaTypes.includes('video')
}

export function shouldAllowMediaPermissionRequest(
  webContents: PermissionWebContentsLike | null | undefined,
  permission: string,
  details: PermissionDetailsLike | null | undefined,
  options: WindowNavigationGuardOptions
): boolean {
  if (permission !== 'fullscreen' && !isMediaCapturePermissionKind(permission, details)) {
    return false
  }

  return isTrustedRendererPermissionContext(webContents, { ...options, details })
}

export function shouldAllowMediaPermissionCheck(
  webContents: PermissionWebContentsLike | null | undefined,
  permission: string,
  requestingOrigin: string | null | undefined,
  details: PermissionDetailsLike | null | undefined,
  options: WindowNavigationGuardOptions
): boolean {
  const allowedPermission =
    permission === 'fullscreen' ||
    permission === 'media' ||
    permission === 'audioCapture' ||
    permission === 'videoCapture'

  if (!allowedPermission) {
    return false
  }

  return isTrustedRendererPermissionContext(webContents, {
    ...options,
    details,
    requestingOrigin
  })
}

export { BLOCKED_EXECUTABLE_EXTENSIONS }
