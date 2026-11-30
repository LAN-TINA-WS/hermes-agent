import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  createMediaStreamResponse,
  createMediaThumbnailResponse,
  mediaMimeTypeForPath,
  parseByteRange
} from './media-range'

describe('media-range', () => {
  it('parses open, bounded, clamped, suffix, and invalid byte ranges', () => {
    expect(parseByteRange(null, 100)).toBeNull()
    expect(parseByteRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 })
    expect(parseByteRange('bytes=10-25', 100)).toEqual({ start: 10, end: 25 })
    expect(parseByteRange('bytes=80-999', 100)).toEqual({ start: 80, end: 99 })
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseByteRange('bytes=100-120', 100)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=50-20', 100)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable')
  })

  it('serves 206 Partial Content with Accept-Ranges and Content-Range', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-media-range-'))
    const filePath = path.join(tmpDir, 'sample.mp4')
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    fs.writeFileSync(filePath, payload)

    try {
      // Full 200 response advertises Accept-Ranges: bytes
      const fullRes = await createMediaStreamResponse(filePath, new Request('hermes-media://local/sample.mp4'))
      expect(fullRes.status).toBe(200)
      expect(fullRes.headers.get('accept-ranges')).toBe('bytes')
      expect(fullRes.headers.get('content-type')).toBe('video/mp4')
      expect(fullRes.headers.get('content-length')).toBe(String(payload.length))
      expect(Buffer.from(await fullRes.arrayBuffer()).toString('utf8')).toBe(payload.toString('utf8'))

      // Range request returns 206 Partial Content with exact slice
      const rangeRes = await createMediaStreamResponse(
        filePath,
        new Request('hermes-media://local/sample.mp4', { headers: { Range: 'bytes=10-19' } })
      )

      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('accept-ranges')).toBe('bytes')
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 10-19/${payload.length}`)
      expect(rangeRes.headers.get('content-length')).toBe('10')
      expect(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8')).toBe('abcdefghij')

      // Out-of-bounds range returns 416
      const badRes = await createMediaStreamResponse(
        filePath,
        new Request('hermes-media://local/sample.mp4', { headers: { Range: 'bytes=500-600' } })
      )

      expect(badRes.status).toBe(416)
      expect(badRes.headers.get('content-range')).toBe(`bytes */${payload.length}`)

      // HEAD returns headers without body
      const headRes = await createMediaStreamResponse(
        filePath,
        new Request('hermes-media://local/sample.mp4', { method: 'HEAD' })
      )

      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('accept-ranges')).toBe('bytes')
      expect(headRes.headers.get('content-length')).toBe(String(payload.length))
      expect(mediaMimeTypeForPath('clip.webm')).toBe('video/webm')
      expect(mediaMimeTypeForPath('voice.opus')).toBe('audio/ogg; codecs=opus')

      // HEAD with Range returns 206 headers without body
      const headRangeRes = await createMediaStreamResponse(
        filePath,
        new Request('hermes-media://local/sample.mp4', { method: 'HEAD', headers: { Range: 'bytes=0-9' } })
      )

      expect(headRangeRes.status).toBe(206)
      expect(headRangeRes.headers.get('content-range')).toBe(`bytes 0-9/${payload.length}`)
      expect(headRangeRes.headers.get('content-length')).toBe('10')

      // Mid-stream cancellation (rapid scrubber drag) tears down cleanly
      const largePath = path.join(tmpDir, 'large.mp4')
      fs.writeFileSync(largePath, Buffer.alloc(256 * 1024, 0x61))

      const streamRes = await createMediaStreamResponse(
        largePath,
        new Request('hermes-media://local/large.mp4', { headers: { Range: 'bytes=0-' } })
      )

      expect(streamRes.status).toBe(206)
      const reader = streamRes.body?.getReader()
      expect(reader).toBeDefined()
      const firstChunk = await reader!.read()
      expect(firstChunk.done).toBe(false)
      await reader!.cancel()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns 304 for passthrough ETags and clamps tall narrow thumbnails by maxHeight', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-media-thumb-'))
    const filePath = path.join(tmpDir, 'tall.png')
    fs.writeFileSync(filePath, Buffer.alloc(64, 0x42))
    const stat = fs.statSync(filePath)
    const mtimeMs = Math.trunc(stat.mtimeMs)
    const passthroughEtag = `"${stat.size}-${mtimeMs}"`

    const resizeCalls: Array<{ width?: number; height?: number; quality?: string }> = []
    const fakeFactory = {
      createFromPath: () => ({
        getBitmap: () => Buffer.from([255, 255, 255, 255]),
        getSize: () => ({ width: 200, height: 1200 }),
        isEmpty: () => false,
        resize: (opts: { width?: number; height?: number; quality?: string }) => {
          resizeCalls.push(opts)

          return {
            getBitmap: () => Buffer.from([255, 255, 255, 255]),
            getSize: () => ({ width: 107, height: 640 }),
            isEmpty: () => false,
            resize: () => {
              throw new Error('unexpected nested resize')
            },
            toJPEG: () => Buffer.from('jpeg-thumb'),
            toPNG: () => Buffer.from('png-thumb')
          }
        },
        toJPEG: () => Buffer.from('jpeg-raw'),
        toPNG: () => Buffer.from('png-raw')
      })
    }

    try {
      const notModified = await createMediaThumbnailResponse(
        filePath,
        new Request('hermes-media://local/tall.png?thumb=320', {
          headers: { 'If-None-Match': passthroughEtag }
        }),
        320,
        fakeFactory
      )
      expect(notModified?.status).toBe(304)

      const res = await createMediaThumbnailResponse(
        filePath,
        new Request('hermes-media://local/tall.png?thumb=320'),
        320,
        fakeFactory
      )
      expect(res?.status).toBe(200)
      expect(resizeCalls).toEqual([{ height: 640, quality: 'good' }])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
