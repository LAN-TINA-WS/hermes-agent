import fs from 'node:fs'
import path from 'node:path'

const STREAMABLE_MEDIA_MIME: Record<string, string> = {
  '.avi': 'video/x-msvideo',
  '.bmp': 'image/bmp',
  '.flac': 'audio/flac',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.m4a': 'audio/mp4',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.png': 'image/png',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp'
}

export const THUMBNAIL_MEDIA_EXTS = new Set(['.bmp', '.jpeg', '.jpg', '.png', '.webp'])
export const THUMB_MIN_WIDTH = 64
export const THUMB_MAX_WIDTH = 1200

const THUMB_CACHE_MAX_ENTRIES = 150
const THUMB_CACHE_MAX_BYTES = 25 * 1024 * 1024
const THUMB_SMALL_IMAGE_BYTES = 128 * 1024
const THUMB_PASSTHROUGH_MAX_BYTES = 256 * 1024
const THUMB_JPEG_QUALITY = 82
const IMAGE_CACHE_CONTROL = 'private, max-age=300'

export interface ThumbnailNativeImage {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): ThumbnailNativeImage
  toPNG(): Buffer
  toJPEG(quality: number): Buffer
  toBitmap?: () => Buffer
}

export interface ThumbnailImageFactory {
  createFromPath(filePath: string): ThumbnailNativeImage
}

export interface ThumbnailCacheEntry {
  buffer: Uint8Array<ArrayBuffer>
  contentType: string
  etag: string
}

export interface ThumbnailCache {
  get(key: string): ThumbnailCacheEntry | undefined
  set(key: string, entry: ThumbnailCacheEntry): void
  clear(): void
  readonly size: number
  readonly totalBytes: number
}

export function createThumbnailCache(
  options: { maxEntries?: number; maxBytes?: number } = {}
): ThumbnailCache {
  const maxEntries = Math.max(1, options.maxEntries ?? THUMB_CACHE_MAX_ENTRIES)
  const maxBytes = Math.max(1024, options.maxBytes ?? THUMB_CACHE_MAX_BYTES)
  const entries = new Map<string, ThumbnailCacheEntry>()
  let totalBytes = 0

  return {
    get(key: string) {
      const entry = entries.get(key)

      if (!entry) {
        return undefined
      }

      // Refresh recency for LRU eviction.
      entries.delete(key)
      entries.set(key, entry)

      return entry
    },
    set(key: string, entry: ThumbnailCacheEntry) {
      const byteLength = entry.buffer.byteLength

      if (byteLength > maxBytes) {
        return
      }

      const existing = entries.get(key)

      if (existing) {
        totalBytes -= existing.buffer.byteLength
        entries.delete(key)
      }

      while (entries.size >= maxEntries || totalBytes + byteLength > maxBytes) {
        const oldestKey = entries.keys().next().value

        if (oldestKey === undefined) {
          break
        }

        const oldest = entries.get(oldestKey)
        entries.delete(oldestKey)

        if (oldest) {
          totalBytes -= oldest.buffer.byteLength
        }
      }

      entries.set(key, entry)
      totalBytes += byteLength
    },
    clear() {
      entries.clear()
      totalBytes = 0
    },
    get size() {
      return entries.size
    },
    get totalBytes() {
      return totalBytes
    }
  }
}

const defaultThumbCache = createThumbnailCache()

export function clearThumbnailCache(): void {
  defaultThumbCache.clear()
}

export function parseThumbWidth(raw: string | null | undefined): number | null {
  if (raw == null || raw.trim() === '') {
    return null
  }

  const parsed = Number.parseInt(raw, 10)

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null
  }

  return Math.min(THUMB_MAX_WIDTH, Math.max(THUMB_MIN_WIDTH, parsed))
}

function hasAlphaTransparency(image: ThumbnailNativeImage): boolean {
  if (typeof image.toBitmap !== 'function') {
    return false
  }

  const bitmap = image.toBitmap()

  if (!bitmap || bitmap.length < 4) {
    return false
  }

  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] < 255) {
      return true
    }
  }

  return false
}

/**
 * Generate (or serve from bounded LRU cache) a downscaled raster thumbnail for
 * `hermes-media://...?thumb=<width>`. Returns `null` when the file should fall
 * back to full-file streaming (unsupported format, decode failure, or already
 * small enough to serve untouched).
 */
export async function createMediaThumbnailResponse(
  resolvedPath: string,
  request: Request,
  thumbWidth: number,
  imageFactory: ThumbnailImageFactory,
  cache: ThumbnailCache = defaultThumbCache
): Promise<Response | null> {
  const ext = path.extname(resolvedPath).toLowerCase()

  if (!THUMBNAIL_MEDIA_EXTS.has(ext)) {
    return null
  }

  let stat: fs.Stats

  try {
    stat = await fs.promises.stat(resolvedPath)
  } catch {
    return new Response('Media not found', { status: 404 })
  }

  if (!stat.isFile()) {
    return new Response('Media not found', { status: 404 })
  }

  const isHead = request.method.toUpperCase() === 'HEAD'
  const mtimeMs = Math.trunc(stat.mtimeMs)
  const etag = `"${stat.size}-${mtimeMs}-t${thumbWidth}"`
  const passthroughEtag = `"${stat.size}-${mtimeMs}"`
  const ifNoneMatch = request.headers.get('if-none-match')

  if (ifNoneMatch === etag || ifNoneMatch === passthroughEtag) {
    return new Response(null, {
      status: 304,
      headers: {
        'Cache-Control': IMAGE_CACHE_CONTROL,
        ETag: ifNoneMatch
      }
    })
  }

  const cacheKey = `${resolvedPath}:${stat.size}:${mtimeMs}:${thumbWidth}`
  let entry = cache.get(cacheKey)

  if (!entry) {
    let image: ThumbnailNativeImage

    try {
      image = imageFactory.createFromPath(resolvedPath)
    } catch {
      return null
    }

    if (!image || image.isEmpty()) {
      return null
    }

    const size = image.getSize()

    if (size.width <= 0 || size.height <= 0) {
      return null
    }

    const maxHeight = thumbWidth * 2

    if (size.width <= thumbWidth && size.height <= maxHeight && stat.size <= THUMB_PASSTHROUGH_MAX_BYTES) {
      return null
    }

    let target = image

    if (size.width > thumbWidth || size.height > maxHeight) {
      const widthRatio = size.width / thumbWidth
      const heightRatio = size.height / maxHeight

      target =
        widthRatio >= heightRatio
          ? image.resize({ width: thumbWidth, quality: 'good' })
          : image.resize({ height: maxHeight, quality: 'good' })
    }
    const mayHaveAlpha = ext === '.png' || ext === '.webp'
    const usePng = mayHaveAlpha && (stat.size <= THUMB_SMALL_IMAGE_BYTES || hasAlphaTransparency(target))
    const encoded = usePng ? target.toPNG() : target.toJPEG(THUMB_JPEG_QUALITY)

    if (!encoded || encoded.byteLength === 0) {
      return null
    }

    // Copy into an isolated Uint8Array so pooled Node Buffer slabs are never retained.
    entry = {
      buffer: new Uint8Array(encoded),
      contentType: usePng ? 'image/png' : 'image/jpeg',
      etag
    }
    cache.set(cacheKey, entry)
  }

  return new Response(isHead ? null : entry.buffer, {
    status: 200,
    headers: {
      'Cache-Control': IMAGE_CACHE_CONTROL,
      'Content-Length': String(entry.buffer.byteLength),
      'Content-Type': entry.contentType,
      ETag: entry.etag
    }
  })
}

export type ParsedByteRange = { start: number; end: number } | 'unsatisfiable' | null

/**
 * Parse a single HTTP `Range: bytes=...` header per RFC 9110 section 14.1.2.
 * Returns `null` when absent/unrecognized (serve 200 full file), `'unsatisfiable'`
 * when the requested range is out of bounds (serve 416), or `{ start, end }`
 * inclusive byte offsets (serve 206 Partial Content).
 */
export function parseByteRange(rangeHeader: string | null | undefined, fileSize: number): ParsedByteRange {
  if (!rangeHeader) {
    return null
  }

  const trimmed = rangeHeader.trim()

  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return null
  }

  const spec = trimmed.slice('bytes='.length).split(',')[0]?.trim() ?? ''
  const match = /^(\d*)-(\d*)$/.exec(spec)

  if (!match) {
    return 'unsatisfiable'
  }

  const [, rawStart, rawEnd] = match

  if (!rawStart && !rawEnd) {
    return 'unsatisfiable'
  }

  if (fileSize <= 0) {
    return 'unsatisfiable'
  }

  if (!rawStart) {
    const suffixLength = Number.parseInt(rawEnd, 10)

    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return 'unsatisfiable'
    }

    const start = Math.max(0, fileSize - suffixLength)

    return { start, end: fileSize - 1 }
  }

  const start = Number.parseInt(rawStart, 10)

  if (!Number.isFinite(start) || start < 0 || start >= fileSize) {
    return 'unsatisfiable'
  }

  if (!rawEnd) {
    return { start, end: fileSize - 1 }
  }

  const end = Math.min(Number.parseInt(rawEnd, 10), fileSize - 1)

  if (!Number.isFinite(end) || end < start) {
    return 'unsatisfiable'
  }

  return { start, end }
}

export function mediaMimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()

  return STREAMABLE_MEDIA_MIME[ext] ?? 'application/octet-stream'
}

const STREAM_CHUNK_SIZE = 64 * 1024

function fileSliceToWebStream(filePath: string, start: number, end: number): ReadableStream<Uint8Array> {
  let nodeStream: fs.ReadStream | null = null
  let closed = false

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream = fs.createReadStream(filePath, { start, end, highWaterMark: STREAM_CHUNK_SIZE })

      nodeStream.on('data', (chunk: string | Buffer) => {
        if (closed) {
          return
        }

        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk

        try {
          controller.enqueue(new Uint8Array(bytes))

          if ((controller.desiredSize ?? 0) <= 0) {
            nodeStream?.pause()
          }
        } catch {
          closed = true
          nodeStream?.destroy()
        }
      })

      nodeStream.on('end', () => {
        if (!closed) {
          closed = true

          try {
            controller.close()
          } catch {
            // Stream already closed/cancelled by consumer.
          }
        }
      })

      nodeStream.on('error', error => {
        if (!closed) {
          closed = true

          try {
            controller.error(error)
          } catch {
            // Stream already closed/cancelled by consumer.
          }
        }
      })
    },
    pull() {
      if (!closed && nodeStream?.isPaused()) {
        nodeStream.resume()
      }
    },
    cancel() {
      closed = true
      const stream = nodeStream
      nodeStream = null

      if (!stream || stream.closed) {
        return
      }

      return new Promise<void>(resolve => {
        const done = () => resolve()
        stream.once('close', done)
        stream.once('error', done)
        stream.destroy()
      })
    }
  })
}

/**
 * Serve a local audio/video file with true HTTP Range (206 Partial Content) and
 * `Accept-Ranges: bytes` headers so Chromium's `<video>` / `<audio>` elements can
 * scrub/seek smoothly. (`electron.net.fetch('file://...')` omits Range/206 headers.)
 */
export async function createMediaStreamResponse(resolvedPath: string, request: Request): Promise<Response> {
  let stat: fs.Stats

  try {
    stat = await fs.promises.stat(resolvedPath)
  } catch {
    return new Response('Media not found', { status: 404 })
  }

  if (!stat.isFile()) {
    return new Response('Media not found', { status: 404 })
  }

  const fileSize = stat.size
  const isHead = request.method.toUpperCase() === 'HEAD'
  const contentType = mediaMimeTypeForPath(resolvedPath)
  const isImage = contentType.startsWith('image/')
  const etag = `"${fileSize}-${Math.trunc(stat.mtimeMs)}"`

  if (isImage && !request.headers.get('range') && request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        'Cache-Control': IMAGE_CACHE_CONTROL,
        ETag: etag
      }
    })
  }

  const baseHeaders: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': isImage ? IMAGE_CACHE_CONTROL : 'no-store',
    'Content-Type': contentType,
    ...(isImage ? { ETag: etag } : {})
  }

  const parsedRange = parseByteRange(request.headers.get('range'), fileSize)

  if (parsedRange === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${fileSize}`
      }
    })
  }

  if (parsedRange) {
    const { start, end } = parsedRange
    const chunkSize = end - start + 1

    return new Response(isHead ? null : fileSliceToWebStream(resolvedPath, start, end), {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Length': String(chunkSize),
        'Content-Range': `bytes ${start}-${end}/${fileSize}`
      }
    })
  }

  if (isHead || fileSize === 0) {
    return new Response(isHead ? null : new Uint8Array(0), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Length': String(fileSize)
      }
    })
  }

  return new Response(fileSliceToWebStream(resolvedPath, 0, fileSize - 1), {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Length': String(fileSize)
    }
  })
}
