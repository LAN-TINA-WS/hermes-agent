import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { fetchHttpResourceBuffer, pruneComposerImagesDir } from './media-resource-guard'

test('pruneComposerImagesDir evicts expired TTL files and enforces LRU count/size caps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-composer-prune-'))
  const now = 1_700_000_000_000

  const oldFile = path.join(dir, 'old.png')
  const f1 = path.join(dir, 'a.png')
  const f2 = path.join(dir, 'b.png')
  const f3 = path.join(dir, 'c.png')

  fs.writeFileSync(oldFile, Buffer.alloc(100, 1))
  fs.writeFileSync(f1, Buffer.alloc(100, 2))
  fs.writeFileSync(f2, Buffer.alloc(100, 3))
  fs.writeFileSync(f3, Buffer.alloc(100, 4))

  fs.utimesSync(oldFile, new Date(now - 20_000), new Date(now - 20_000))
  fs.utimesSync(f1, new Date(now - 3_000), new Date(now - 3_000))
  fs.utimesSync(f2, new Date(now - 2_000), new Date(now - 2_000))
  fs.utimesSync(f3, new Date(now - 1_000), new Date(now - 1_000))

  try {
    const result = await pruneComposerImagesDir(dir, {
      maxAgeMs: 10_000,
      maxBytes: 250,
      maxFiles: 2,
      now: () => now
    })

    assert.equal(result.removedFiles, 2)
    assert.equal(result.remainingFiles, 2)
    assert.equal(result.remainingBytes, 200)
    assert.equal(fs.existsSync(oldFile), false)
    assert.equal(fs.existsSync(f1), false)
    assert.equal(fs.existsSync(f2), true)
    assert.equal(fs.existsSync(f3), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchHttpResourceBuffer follows bounded redirects and enforces byte cap', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/final' })
      res.end()

      return
    }

    if (req.url === '/final') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(Buffer.from('png-bytes'))

      return
    }

    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(Buffer.alloc(2048, 7))

      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as any
  const baseUrl = `http://127.0.0.1:${addr.port}`

  try {
    const ok = await fetchHttpResourceBuffer(`${baseUrl}/redirect`, {
      allowedOrigins: [baseUrl],
      maxBytes: 1024,
      maxRedirects: 2
    })
    assert.equal(ok.mimeType, 'image/png')
    assert.equal(ok.buffer.toString('utf8'), 'png-bytes')

    await assert.rejects(
      fetchHttpResourceBuffer(`${baseUrl}/big`, { allowedOrigins: [baseUrl], maxBytes: 512 }),
      /maximum allowed size/
    )
    await assert.rejects(fetchHttpResourceBuffer(`${baseUrl}/final`), /Blocked resource URL/)
    await assert.rejects(
      fetchHttpResourceBuffer('http://169.254.169.254/latest/meta-data/'),
      /Blocked resource URL/
    )
    await assert.rejects(fetchHttpResourceBuffer('ftp://example.com/a.png'), /Unsupported resource URL protocol/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('fetchHttpResourceBuffer blocks redirects from an allowlisted origin to an unallowlisted private host', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/ssrf') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()

      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as any
  const baseUrl = `http://127.0.0.1:${addr.port}`

  try {
    await assert.rejects(
      fetchHttpResourceBuffer(`${baseUrl}/ssrf`, { allowedOrigins: [baseUrl] }),
      /Blocked resource URL/
    )
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
