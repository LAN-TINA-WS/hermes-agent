import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { scanGitRepos } from './git-repo-scan'
import { invalidateRepoStatusCache, repoStatus, reviewStage } from './git-review-ops'
import { clearGitRootCache, findGitRootAsync, gitRootForIpc } from './git-root'
import {
  clearThumbnailCache,
  createMediaStreamResponse,
  createMediaThumbnailResponse,
  createThumbnailCache,
  mediaMimeTypeForPath,
  parseThumbWidth,
  type ThumbnailImageFactory,
  type ThumbnailNativeImage
} from './media-range'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)

  return dir
}

function makeGitRepo(): string {
  const dir = makeTempDir('hermes-perf-repo-')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'hermes-test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Hermes Test'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'line1\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'initial'], { cwd: dir })

  return dir
}

function makeFakeNativeImage(options: {
  width: number
  height: number
  transparent?: boolean
  empty?: boolean
  pngBytes?: Buffer
  jpegBytes?: Buffer
}): { factory: ThumbnailImageFactory; resizeCalls: Array<{ width?: number; quality?: string }>; createCalls: number } {
  const resizeCalls: Array<{ width?: number; quality?: string }> = []
  let createCalls = 0

  const makeImage = (w: number, h: number): ThumbnailNativeImage => ({
    isEmpty: () => Boolean(options.empty),
    getSize: () => ({ width: w, height: h }),
    resize(opts) {
      resizeCalls.push({ width: opts.width, quality: opts.quality })
      const nextWidth = opts.width ?? w
      const nextHeight = Math.max(1, Math.round((h * nextWidth) / Math.max(1, w)))

      return makeImage(nextWidth, nextHeight)
    },
    toPNG: () => options.pngBytes ?? Buffer.from('PNG_THUMB_DATA'),
    toJPEG: quality => options.jpegBytes ?? Buffer.from(`JPEG_THUMB_Q${quality}`),
    toBitmap: () => Buffer.from(options.transparent ? [255, 255, 255, 128] : [255, 255, 255, 255])
  })

  return {
    get createCalls() {
      return createCalls
    },
    resizeCalls,
    factory: {
      createFromPath() {
        createCalls += 1

        return makeImage(options.width, options.height)
      }
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  clearThumbnailCache()
  clearGitRootCache()
  invalidateRepoStatusCache()

  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true })
  }
})

describe('media-range raster streaming and thumbnails', () => {
  it('maps raster image MIME types and parses clamped thumb widths', () => {
    expect(mediaMimeTypeForPath('a.png')).toBe('image/png')
    expect(mediaMimeTypeForPath('a.jpg')).toBe('image/jpeg')
    expect(mediaMimeTypeForPath('a.jpeg')).toBe('image/jpeg')
    expect(mediaMimeTypeForPath('a.webp')).toBe('image/webp')
    expect(mediaMimeTypeForPath('a.gif')).toBe('image/gif')
    expect(mediaMimeTypeForPath('a.bmp')).toBe('image/bmp')

    expect(parseThumbWidth(null)).toBeNull()
    expect(parseThumbWidth('')).toBeNull()
    expect(parseThumbWidth('0')).toBeNull()
    expect(parseThumbWidth('abc')).toBeNull()
    expect(parseThumbWidth('16')).toBe(64)
    expect(parseThumbWidth('480')).toBe(480)
    expect(parseThumbWidth('4096')).toBe(1200)
  })

  it('adds ETag and Cache-Control and returns 304 for image responses', async () => {
    const dir = makeTempDir('hermes-img-stream-')
    const filePath = path.join(dir, 'banner.png')
    const payload = Buffer.from('fake-png-payload')
    fs.writeFileSync(filePath, payload)

    const res = await createMediaStreamResponse(filePath, new Request('hermes-media://stream/banner.png'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('private, max-age=300')
    const etag = res.headers.get('etag')
    expect(etag).toBeTruthy()
    expect(Buffer.from(await res.arrayBuffer())).toEqual(payload)

    const notModified = await createMediaStreamResponse(
      filePath,
      new Request('hermes-media://stream/banner.png', { headers: { 'If-None-Match': etag! } })
    )

    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('etag')).toBe(etag)
  })

  it('resizes wide opaque photos to JPEG quality 82, preserves transparent PNGs, and caches in bounded LRU', async () => {
    const dir = makeTempDir('hermes-thumb-')
    const photoPath = path.join(dir, 'photo.png')
    fs.writeFileSync(photoPath, Buffer.alloc(300 * 1024, 1))

    const opaque = makeFakeNativeImage({ width: 2400, height: 1600, transparent: false })
    const cache = createThumbnailCache({ maxEntries: 2, maxBytes: 1024 * 1024 })

    const first = await createMediaThumbnailResponse(
      photoPath,
      new Request('hermes-media://stream/photo.png?thumb=480'),
      480,
      opaque.factory,
      cache
    )

    expect(first).not.toBeNull()
    expect(first!.status).toBe(200)
    expect(first!.headers.get('content-type')).toBe('image/jpeg')
    expect(first!.headers.get('cache-control')).toBe('private, max-age=300')
    expect(Buffer.from(await first!.arrayBuffer()).toString('utf8')).toBe('JPEG_THUMB_Q82')
    expect(opaque.resizeCalls).toEqual([{ width: 480, quality: 'good' }])
    expect(opaque.createCalls).toBe(1)

    // Second request hits LRU cache without re-decoding from disk.
    const second = await createMediaThumbnailResponse(
      photoPath,
      new Request('hermes-media://stream/photo.png?thumb=480'),
      480,
      opaque.factory,
      cache
    )

    expect(second!.status).toBe(200)
    expect(opaque.createCalls).toBe(1)

    // Transparent PNG keeps image/png format.
    const alphaPath = path.join(dir, 'ui.png')
    fs.writeFileSync(alphaPath, Buffer.alloc(300 * 1024, 2))
    const transparent = makeFakeNativeImage({ width: 1600, height: 900, transparent: true })

    const alphaRes = await createMediaThumbnailResponse(
      alphaPath,
      new Request('hermes-media://stream/ui.png?thumb=480'),
      480,
      transparent.factory,
      cache
    )

    expect(alphaRes!.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await alphaRes!.arrayBuffer()).toString('utf8')).toBe('PNG_THUMB_DATA')

    // GIF falls back to null so animated GIFs stream untouched.
    const gifPath = path.join(dir, 'anim.gif')
    fs.writeFileSync(gifPath, Buffer.from('GIF89a'))

    const gifRes = await createMediaThumbnailResponse(
      gifPath,
      new Request('hermes-media://stream/anim.gif?thumb=480'),
      480,
      opaque.factory,
      cache
    )

    expect(gifRes).toBeNull()

    // Bounded LRU evicts oldest entry when maxEntries is exceeded.
    const thirdPath = path.join(dir, 'third.jpg')
    fs.writeFileSync(thirdPath, Buffer.alloc(300 * 1024, 3))
    await createMediaThumbnailResponse(
      thirdPath,
      new Request('hermes-media://stream/third.jpg?thumb=480'),
      480,
      opaque.factory,
      cache
    )
    expect(cache.size).toBe(2)
  })
})

describe('git-repo-scan Windows junk exclusions', () => {
  it('skips AppData, OneDrive, media, and build dirs while scanning normal/Desktop/Documents repos', async () => {
    const root = makeTempDir('hermes-junk-scan-')

    const makeFakeRepo = (rel: string) => {
      const full = path.join(root, rel)
      fs.mkdirSync(path.join(full, '.git'), { recursive: true })
      fs.writeFileSync(path.join(full, '.git', 'HEAD'), 'ref: refs/heads/main\n')

      return full
    }

    makeFakeRepo(path.join('AppData', 'Local', 'nested-repo'))
    makeFakeRepo(path.join('OneDrive', 'synced-repo'))
    makeFakeRepo(path.join('Pictures', 'photo-repo'))
    makeFakeRepo(path.join('__pycache__', 'cache-repo'))
    makeFakeRepo(path.join('dist', 'built-repo'))
    makeFakeRepo(path.join('target', 'rust-repo'))

    const desktopRepo = makeFakeRepo(path.join('Desktop', 'my-app'))
    const docsRepo = makeFakeRepo(path.join('Documents', 'notes-repo'))
    const codeRepo = makeFakeRepo(path.join('code', 'hermes'))

    const found = await scanGitRepos([root], { enabled: true, maxDepth: 3 })
    const roots = found.map(item => item.root).sort()

    expect(roots).toEqual([codeRepo, desktopRepo, docsRepo].sort())
  })
})

describe('git-root async lookup and short-lived cache', () => {
  it('caches repeated gitRootForIpc and findGitRootAsync lookups without redundant disk access', async () => {
    const root = makeTempDir('hermes-git-root-cache-')
    const subDir = path.join(root, 'a', 'b')
    fs.mkdirSync(path.join(root, '.git'), { recursive: true })
    fs.mkdirSync(subDir, { recursive: true })

    const accessSpy = vi.spyOn(fs.promises, 'access')

    expect(await gitRootForIpc(subDir)).toBe(root)
    const callsAfterFirst = accessSpy.mock.calls.length
    expect(callsAfterFirst).toBeGreaterThan(0)

    expect(await gitRootForIpc(subDir)).toBe(root)
    expect(await findGitRootAsync(subDir)).toBe(root)
    expect(accessSpy.mock.calls.length).toBe(callsAfterFirst)

    clearGitRootCache()
    expect(await gitRootForIpc(subDir)).toBe(root)
    expect(accessSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst)
  })
})

describe('git-review-ops repoStatus coalescing and fresh working-tree visibility', () => {
  it('coalesces concurrent repoStatus calls and immediately reflects working-tree and staged mutations', async () => {
    const dir = makeGitRepo()

    // Concurrent calls share one computation (same resolved object reference).
    const [a, b] = await Promise.all([repoStatus(dir, 'git'), repoStatus(dir, 'git')])
    assert.ok(a)
    assert.equal(a, b)
    assert.equal(a.changed, 0)
    assert.equal(a.added, 0)
    assert.equal(a.removed, 0)

    // Subsequent working-tree edit is reflected immediately (no stale TTL mask).
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'line1\nline2\nline3\n')
    const unstaged = await repoStatus(dir, 'git')
    assert.ok(unstaged)
    assert.notEqual(unstaged, a)
    assert.equal(unstaged.unstaged, 1)
    assert.equal(unstaged.added, 2)

    // Stage it and verify staged counts update immediately.
    await reviewStage(dir, 'tracked.txt', 'git')

    const updated = await repoStatus(dir, 'git')
    assert.ok(updated)
    assert.equal(updated.staged, 1)
    assert.equal(updated.added, 2)
  })
})

describe('main.ts performance fix guardrails', () => {
  it('wires keep-alive loopback agent, net.fetch link titles, and bounded runGit timeout', () => {
    const mainSource = fs.readFileSync(path.join(import.meta.dirname, 'main.ts'), 'utf8')

    expect(mainSource).toContain('const LOOPBACK_HTTP_AGENT = new http.Agent({')
    expect(mainSource).toContain("agent: parsed.protocol === 'http:' ? LOOPBACK_HTTP_AGENT : undefined")
    expect(mainSource).not.toContain("spawn('curl'")
    expect(mainSource).toContain('TITLE_FETCH_MAX_CONCURRENT = 5')
    expect(mainSource).toContain('allowBrowserFallback')
    expect(mainSource).toContain('DEFAULT_RUN_GIT_TIMEOUT_MS = 15_000')
    expect(mainSource).toContain('CONNECTION_CONFIG_STAT_TTL_MS = 1_500')
    expect(mainSource).toContain('ACTIVE_PROFILE_STAT_TTL_MS = 2_000')
  })
})
