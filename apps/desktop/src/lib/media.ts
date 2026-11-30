import { translateNow } from '@/i18n/runtime'
import { readDesktopFileDataUrl } from '@/lib/desktop-fs'
import { fileUrlToPath, hasUrlScheme, pathToFileUrl } from '@/lib/path-url'
import { $connection } from '@/store/session'

export type MediaKind = 'audio' | 'image' | 'video' | 'file'

interface MediaInfo {
  kind: MediaKind
  mime: string
}

const MEDIA_BY_EXT: Record<string, MediaInfo> = {
  avi: { kind: 'video', mime: 'video/x-msvideo' },
  bmp: { kind: 'image', mime: 'image/bmp' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  gif: { kind: 'image', mime: 'image/gif' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  mkv: { kind: 'video', mime: 'video/x-matroska' },
  mov: { kind: 'video', mime: 'video/quicktime' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  opus: { kind: 'audio', mime: 'audio/ogg; codecs=opus' },
  png: { kind: 'image', mime: 'image/png' },
  svg: { kind: 'image', mime: 'image/svg+xml' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  webm: { kind: 'video', mime: 'video/webm' },
  webp: { kind: 'image', mime: 'image/webp' }
}

const STREAMABLE_RASTER_IMAGE_EXTS = new Set(['bmp', 'gif', 'jpeg', 'jpg', 'png', 'webp'])
const THUMB_MIN_WIDTH = 64
const THUMB_MAX_WIDTH = 1200

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function mediaExt(path: string): string | undefined {
  let target = path

  if (hasUrlScheme(path)) {
    try {
      const parsed = new URL(path)
      target = safeDecodeUriComponent(parsed.pathname)
    } catch {
      target = path.split(/[?#]/, 1)[0] ?? path
    }
  }

  const base = target.split(/[\\/]/).filter(Boolean).pop() ?? ''
  const dot = base.lastIndexOf('.')

  if (dot <= 0 || dot === base.length - 1) {
    return undefined
  }

  return base.slice(dot + 1).toLowerCase()
}

function mediaInfo(path: string): MediaInfo | undefined {
  const ext = mediaExt(path)

  return ext ? MEDIA_BY_EXT[ext] : undefined
}

function isStreamableRasterImage(path: string): boolean {
  const ext = mediaExt(path)

  return Boolean(ext && STREAMABLE_RASTER_IMAGE_EXTS.has(ext))
}

export function mediaKind(path: string): MediaKind {
  return mediaInfo(path)?.kind ?? 'file'
}

export function mediaMime(path: string): string {
  return mediaInfo(path)?.mime ?? 'application/octet-stream'
}

export function mediaName(path: string): string {
  if (/^file:/i.test(path)) {
    return fileUrlToPath(path).split(/[\\/]/).filter(Boolean).pop() || path
  }

  if (hasUrlScheme(path)) {
    try {
      const url = new URL(path)
      const decodedPathname = safeDecodeUriComponent(url.pathname)

      return decodedPathname.split(/[\\/]/).filter(Boolean).pop() || path
    } catch {
      // Fall through to path segment split.
    }
  }

  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

export function mediaMarkdownHref(path: string): string {
  return `#media:${encodeURIComponent(path)}`
}

export function isInlineMediaSrc(path: string): boolean {
  return /^(?:https?|data):/i.test(path)
}

const WSL_UNC_PREFIX_RE = /^(?:\/\/|\\\\)(?:wsl\.localhost|wsl\$)(?:[\\/]|$)/i

function isNonWslUncPath(path: string): boolean {
  if (/^(?:\/\/|\\\\)/.test(path)) {
    return !WSL_UNC_PREFIX_RE.test(path)
  }

  if (/^file:\/\//i.test(path)) {
    try {
      const host = new URL(path).hostname.toLowerCase()

      return Boolean(host && host !== 'localhost' && host !== 'wsl.localhost' && host !== 'wsl$')
    } catch {
      return false
    }
  }

  return false
}

function isFileMediaPath(path: string): boolean {
  if (isNonWslUncPath(path)) {
    return false
  }

  return /^(?:file:|\/|~\/|[a-z]:[\\/]|\\\\)/i.test(path)
}

export async function resolveMediaDisplaySrc(path: string): Promise<string> {
  if (isInlineMediaSrc(path) || !isFileMediaPath(path)) {
    return path
  }

  if (typeof window !== 'undefined' && window.hermesDesktop && isRemoteGateway()) {
    return gatewayMediaDataUrl(path)
  }

  if (typeof window !== 'undefined' && window.hermesDesktop && isStreamableRasterImage(path)) {
    return mediaStreamUrl(path)
  }

  if (typeof window === 'undefined' || !window.hermesDesktop?.readFileDataUrl) {
    return mediaExternalUrl(path)
  }

  return window.hermesDesktop.readFileDataUrl(filePathFromMediaPath(path))
}

// Audio/video need a seekable source instead of a whole-file data URL. Keep
// remote URLs untouched, route gateway-local files through the authenticated
// download endpoint, and reserve the Electron protocol for files on this
// desktop machine.
export async function resolveMediaPlaybackSrc(path: string): Promise<string> {
  if (isInlineMediaSrc(path)) {
    return path
  }

  if (window.hermesDesktop && ['audio', 'video'].includes(mediaKind(path))) {
    return isRemoteGateway() ? mediaExternalUrl(path) : mediaStreamUrl(path)
  }

  return resolveMediaDisplaySrc(path)
}

// Resolve a media path to a URL the shell can open. Remote mode rewrites
// gateway-local paths to an authenticated /api/files/download URL (the file
// lives on the gateway, not this disk); local mode keeps the file:// form.
export function mediaExternalUrl(path: string): string {
  if (/^https?:/i.test(path)) {
    return path
  }

  if (isRemoteGateway()) {
    const conn = $connection.get()

    if (conn?.baseUrl && conn.token) {
      const file = encodeURIComponent(filePathFromMediaPath(path))

      return `${conn.baseUrl}/api/files/download?path=${file}&token=${encodeURIComponent(conn.token)}`
    }
  }

  return /^file:/i.test(path) ? path : pathToFileUrl(path)
}

// Custom Electron scheme (registered in electron/main.ts) that streams a local
// file with Range support (and ETag/Cache-Control for raster images). Used for
// audio/video and local raster images to bypass Base64 IPC overhead.
export function mediaStreamUrl(path: string): string {
  return `hermes-media://stream/${encodeURIComponent(filePathFromMediaPath(path))}`
}

// Thumbnail URL over the local Electron `hermes-media://` protocol for raster
// images. Returns null when the path is not a local desktop raster image.
export function mediaThumbUrl(path: string, width = 480): string | null {
  if (
    !path ||
    isInlineMediaSrc(path) ||
    !isFileMediaPath(path) ||
    typeof window === 'undefined' ||
    !window.hermesDesktop ||
    isRemoteGateway() ||
    !isStreamableRasterImage(path)
  ) {
    return null
  }

  const normalizedWidth = Math.min(THUMB_MAX_WIDTH, Math.max(THUMB_MIN_WIDTH, Math.round(Number.isFinite(width) ? width : 480)))

  return `${mediaStreamUrl(path)}?thumb=${normalizedWidth}`
}

export function mediaPathFromMarkdownHref(href?: string): string | null {
  if (!href?.startsWith('#media:')) {
    return null
  }

  try {
    return decodeURIComponent(href.slice('#media:'.length))
  } catch {
    return null
  }
}

export function filePathFromMediaPath(path: string): string {
  return fileUrlToPath(path)
}

// True when this desktop shell is wired to a remote gateway. Local media paths
// then live on the gateway machine, not this disk, so we fetch them over the API.
export function isRemoteGateway(): boolean {
  return $connection.get()?.mode === 'remote'
}

// Fetch gateway-local media as a data URL via the authenticated desktop FS
// bridge. Remote Desktop artifacts can live anywhere the gateway can read
// (workspace, skills, ~/.hermes/cache, etc.); /api/media is intentionally
// narrower and rejects non-images plus images outside its media roots.
export async function gatewayMediaDataUrl(path: string): Promise<string> {
  return readDesktopFileDataUrl(filePathFromMediaPath(path))
}

// Remote-mode replacement for opening gateway-local file paths with file://.
// The file lives on the gateway, so fetch it over the authenticated fs bridge
// and hand the bytes to the local browser shell as a download.
export async function downloadGatewayMediaFile(path: string): Promise<void> {
  const dataUrl = await readDesktopFileDataUrl(filePathFromMediaPath(path))

  if (!dataUrl) {
    throw new Error(translateNow('chatExtras.gatewayNoFileData'))
  }

  const response = await fetch(dataUrl)
  const blobUrl = URL.createObjectURL(await response.blob())
  const anchor = document.createElement('a')
  anchor.href = blobUrl
  anchor.download = mediaName(path)
  anchor.rel = 'noopener noreferrer'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000)
}

export function mediaDisplayLabel(path: string): string {
  const escaped = mediaName(path).replace(/[[\]\\]/g, '\\$&')
  const kind = mediaKind(path)

  return `${translateNow(`chatExtras.mediaPrefixes.${kind}`)}: ${escaped}`
}
