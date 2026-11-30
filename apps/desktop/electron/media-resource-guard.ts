import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'

import { validateLinkTitleUrl } from './ipc-security'

export const DEFAULT_COMPOSER_IMAGE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
export const DEFAULT_COMPOSER_IMAGE_MAX_BYTES = 50 * 1024 * 1024
export const DEFAULT_COMPOSER_IMAGE_MAX_FILES = 100

export const DEFAULT_RESOURCE_FETCH_TIMEOUT_MS = 15_000
export const DEFAULT_RESOURCE_FETCH_MAX_BYTES = 50 * 1024 * 1024
export const DEFAULT_RESOURCE_FETCH_MAX_REDIRECTS = 5

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

export interface PruneComposerImagesOptions {
  maxAgeMs?: number
  maxBytes?: number
  maxFiles?: number
  now?: () => number
  fsImpl?: typeof fs
}

export interface PruneComposerImagesResult {
  removedFiles: number
  removedBytes: number
  remainingFiles: number
  remainingBytes: number
}

/**
 * Prune stale files in `<userData>/composer-images/` by TTL first, then enforce
 * LRU count and total-bytes caps (oldest mtime evicted first).
 */
export async function pruneComposerImagesDir(
  dirPath: string,
  options: PruneComposerImagesOptions = {}
): Promise<PruneComposerImagesResult> {
  const fsImpl = options.fsImpl ?? fs
  const now = (options.now ?? Date.now)()
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_COMPOSER_IMAGE_MAX_AGE_MS
  const maxBytes = options.maxBytes ?? DEFAULT_COMPOSER_IMAGE_MAX_BYTES
  const maxFiles = options.maxFiles ?? DEFAULT_COMPOSER_IMAGE_MAX_FILES

  let names: string[]

  try {
    names = await fsImpl.promises.readdir(dirPath)
  } catch {
    return { removedFiles: 0, removedBytes: 0, remainingFiles: 0, remainingBytes: 0 }
  }

  const entries: Array<{ filePath: string; mtimeMs: number; size: number }> = []

  for (const name of names) {
    const filePath = path.join(dirPath, name)

    try {
      const stat = await fsImpl.promises.lstat(filePath)

      if (!stat.isFile()) {
        continue
      }

      entries.push({ filePath, mtimeMs: stat.mtimeMs, size: stat.size })
    } catch {
      // File may have been removed concurrently.
    }
  }

  let removedFiles = 0
  let removedBytes = 0
  const kept: typeof entries = []

  for (const entry of entries) {
    if (maxAgeMs > 0 && now - entry.mtimeMs > maxAgeMs) {
      try {
        await fsImpl.promises.unlink(entry.filePath)
        removedFiles += 1
        removedBytes += entry.size
      } catch {
        kept.push(entry)
      }
    } else {
      kept.push(entry)
    }
  }

  // Sort oldest first so LRU eviction drops the stalest entries first.
  kept.sort((a, b) => a.mtimeMs - b.mtimeMs)

  let remainingBytes = kept.reduce((sum, item) => sum + item.size, 0)
  let startIndex = 0

  while (startIndex < kept.length && (kept.length - startIndex > maxFiles || remainingBytes > maxBytes)) {
    const victim = kept[startIndex]
    startIndex += 1

    try {
      await fsImpl.promises.unlink(victim.filePath)
      removedFiles += 1
      removedBytes += victim.size
      remainingBytes -= victim.size
    } catch {
      // Best-effort; keep accounting conservative.
    }
  }

  return {
    removedFiles,
    removedBytes,
    remainingFiles: kept.length - startIndex,
    remainingBytes
  }
}

export interface FetchHttpResourceOptions {
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  /**
   * Optional allowlisted origins (e.g. the active local Hermes backend origin)
   * permitted even when they resolve to loopback/private addresses.
   */
  allowedOrigins?: Iterable<string>
  httpImpl?: Pick<typeof http, 'get'>
  httpsImpl?: Pick<typeof https, 'get'>
}

function normalizeOriginSet(origins?: Iterable<string>): Set<string> {
  const out = new Set<string>()

  if (!origins) {
    return out
  }

  for (const raw of origins) {
    try {
      const parsed = new URL(String(raw || '').trim())

      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.add(parsed.origin)
      }
    } catch {
      // Ignore invalid allowlist candidates.
    }
  }

  return out
}

export async function fetchHttpResourceBuffer(
  rawUrl: string,
  options: FetchHttpResourceOptions = {}
): Promise<{ buffer: Buffer; mimeType: string }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESOURCE_FETCH_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_RESOURCE_FETCH_MAX_BYTES
  const maxRedirects = options.maxRedirects ?? DEFAULT_RESOURCE_FETCH_MAX_REDIRECTS
  const httpImpl = options.httpImpl ?? http
  const httpsImpl = options.httpsImpl ?? https
  const allowedOriginSet = normalizeOriginSet(options.allowedOrigins)

  let currentUrl = String(rawUrl || '').trim()

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    let parsed: URL

    try {
      parsed = new URL(currentUrl)
    } catch {
      throw new Error(`Invalid resource URL: ${currentUrl}`)
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported resource URL protocol: ${parsed.protocol}`)
    }

    const isAllowlistedOrigin = allowedOriginSet.has(parsed.origin) && !parsed.username && !parsed.password

    if (!isAllowlistedOrigin && !validateLinkTitleUrl(currentUrl)) {
      throw new Error(`Blocked resource URL (private, loopback, or unsafe host): ${parsed.hostname}`)
    }

    const client = parsed.protocol === 'https:' ? httpsImpl : httpImpl

    const hopResult = await new Promise<
      { kind: 'ok'; buffer: Buffer; mimeType: string } | { kind: 'redirect'; location: string }
    >((resolve, reject) => {
      let settled = false

      const finishReject = (err: Error) => {
        if (settled) {
          return
        }

        settled = true
        reject(err)
      }

      const req = client.get(parsed, res => {
        const statusCode = res.statusCode || 500

        if (REDIRECT_STATUS_CODES.has(statusCode)) {
          const location = res.headers.location
          res.resume()

          if (!location || typeof location !== 'string') {
            finishReject(new Error(`Redirect (${statusCode}) missing Location header for ${currentUrl}`))

            return
          }

          let nextUrl: string

          try {
            nextUrl = new URL(location, parsed).toString()
          } catch {
            finishReject(new Error(`Invalid redirect URL: ${location}`))

            return
          }

          if (!settled) {
            settled = true
            resolve({ kind: 'redirect', location: nextUrl })
          }

          return
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.resume()
          finishReject(new Error(`Failed to fetch ${currentUrl}: HTTP ${statusCode}`))

          return
        }

        const contentLengthHeader = res.headers['content-length']
        const declaredLength = typeof contentLengthHeader === 'string' ? Number.parseInt(contentLengthHeader, 10) : NaN

        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          res.destroy()
          req.destroy()
          finishReject(new Error(`Resource exceeds maximum allowed size (${maxBytes} bytes)`))

          return
        }

        const chunks: Buffer[] = []
        let totalBytes = 0

        res.on('error', err => finishReject(err instanceof Error ? err : new Error(String(err))))
        res.on('data', chunk => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          totalBytes += buf.length

          if (totalBytes > maxBytes) {
            res.destroy()
            req.destroy()
            finishReject(new Error(`Resource exceeds maximum allowed size (${maxBytes} bytes)`))

            return
          }

          chunks.push(buf)
        })
        res.on('end', () => {
          if (settled) {
            return
          }

          settled = true
          resolve({
            kind: 'ok',
            buffer: Buffer.concat(chunks),
            mimeType: String(res.headers['content-type'] || 'application/octet-stream')
          })
        })
      })

      req.on('error', err => finishReject(err instanceof Error ? err : new Error(String(err))))
      req.setTimeout(timeoutMs, () => {
        const err = new Error(`Timed out fetching resource after ${timeoutMs}ms`)
        req.destroy(err)
        finishReject(err)
      })
    })

    if (hopResult.kind === 'ok') {
      return { buffer: hopResult.buffer, mimeType: hopResult.mimeType }
    }

    currentUrl = hopResult.location
  }

  throw new Error(`Too many redirects fetching ${rawUrl}`)
}
