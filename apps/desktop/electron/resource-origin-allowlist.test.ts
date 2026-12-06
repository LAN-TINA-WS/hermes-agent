import assert from 'node:assert/strict'
import http from 'node:http'

import { describe, expect, test } from 'vitest'

import { fetchHttpResourceBuffer } from './media-resource-guard'
import { collectAllowedResourceOriginsFromSources } from './resource-origins'

describe('collectAllowedResourceOriginsFromSources (DESK-01)', () => {
  test('collects local backendPool ports and remoteBaseUrl entries', () => {
    const origins = collectAllowedResourceOriginsFromSources({
      connectionConfig: { mode: 'local', profiles: {}, remote: {} },
      poolEntries: [
        { port: 4321, remoteBaseUrl: null },
        { port: null, remoteBaseUrl: '  http://100.64.0.12:8642/api  ' },
        { port: 0, remoteBaseUrl: '' },
        { port: undefined, remoteBaseUrl: 'https://gateway.local:8443' }
      ]
    })

    const normalized = origins.map(o => new URL(o).origin)
    expect(normalized).toContain('http://127.0.0.1:4321')
    expect(normalized).toContain('http://100.64.0.12:8642')
    expect(normalized).toContain('https://gateway.local:8443')
  })

  test('collects cfg.remote.url, cfg.remote.cloudUrl, and per-profile cfg.profiles[name].url', () => {
    const origins = collectAllowedResourceOriginsFromSources({
      connectionConfig: {
        mode: 'remote',
        profiles: {
          cloudWork: { mode: 'cloud', url: 'https://cloud-agent.hermes.internal:9443/chat' },
          localOnly: { mode: 'local' },
          work: { mode: 'remote', url: '  http://192.168.50.10:8787  ' }
        },
        remote: {
          cloudUrl: 'https://portal-agent.example.local:8443',
          url: 'http://100.101.102.103:8642/hermes'
        }
      },
      poolEntries: []
    })

    const normalized = origins.map(o => new URL(o).origin)
    expect(normalized).toContain('http://100.101.102.103:8642')
    expect(normalized).toContain('https://portal-agent.example.local:8443')
    expect(normalized).toContain('http://192.168.50.10:8787')
    expect(normalized).toContain('https://cloud-agent.hermes.internal:9443')
  })

  test('supports legacy remoteUrl fields, deduplicates origins, and ignores invalid or non-http schemes', () => {
    const origins = collectAllowedResourceOriginsFromSources({
      connectionConfig: {
        mode: 'remote',
        profiles: {
          a: { mode: 'remote', url: 'http://10.0.0.5:8080' },
          b: { mode: 'remote', remoteUrl: 'http://10.0.0.5:8080/subpath' },
          bad: { mode: 'remote', url: 'file:///etc/passwd' },
          blank: { mode: 'remote', url: '   ' },
          js: { mode: 'remote', url: 'javascript:alert(1)' }
        },
        remote: { url: 'http://10.0.0.5:8080' },
        remoteUrl: 'http://10.0.0.6:8080'
      },
      poolEntries: [
        { port: 8080, remoteBaseUrl: 'http://10.0.0.5:8080' },
        { port: 8080, remoteBaseUrl: null }
      ]
    })

    expect(origins.some(o => o.startsWith('file:') || o.startsWith('javascript:'))).toBe(false)
    const normalized = origins.map(o => new URL(o).origin)
    expect(normalized).toContain('http://127.0.0.1:8080')
    expect(normalized).toContain('http://10.0.0.5:8080')
    expect(normalized).toContain('http://10.0.0.6:8080')
    // Duplicate entries should be collapsed.
    expect(new Set(origins).size).toBe(origins.length)
  })

  test('allows fetchHttpResourceBuffer to read PNG bytes from remote pool, cfg.remote.url, and profile url', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    const server = http.createServer((req, res) => {
      if (req.url === '/api/media/avatar.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.end(pngBytes)
        return
      }

      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      // 1. Remote pool entry (port: null, remoteBaseUrl set)
      const fromPool = collectAllowedResourceOriginsFromSources({
        connectionConfig: { mode: 'local', profiles: {}, remote: {} },
        poolEntries: [{ port: null, remoteBaseUrl: baseUrl }]
      })
      const poolResult = await fetchHttpResourceBuffer(`${baseUrl}/api/media/avatar.png`, {
        allowedOrigins: fromPool
      })
      assert.equal(poolResult.mimeType, 'image/png')
      assert.deepEqual(poolResult.buffer, pngBytes)

      // 2. cfg.remote.url
      const fromRemoteCfg = collectAllowedResourceOriginsFromSources({
        connectionConfig: { mode: 'remote', profiles: {}, remote: { url: baseUrl } },
        poolEntries: []
      })
      const remoteResult = await fetchHttpResourceBuffer(`${baseUrl}/api/media/avatar.png`, {
        allowedOrigins: fromRemoteCfg
      })
      assert.deepEqual(remoteResult.buffer, pngBytes)

      // 3. cfg.profiles[name].url
      const fromProfileCfg = collectAllowedResourceOriginsFromSources({
        connectionConfig: {
          mode: 'local',
          profiles: { work: { mode: 'remote', url: `${baseUrl}/workspace` } },
          remote: {}
        },
        poolEntries: []
      })
      const profileResult = await fetchHttpResourceBuffer(`${baseUrl}/api/media/avatar.png`, {
        allowedOrigins: fromProfileCfg
      })
      assert.deepEqual(profileResult.buffer, pngBytes)

      // 4. Negative check: unallowlisted loopback origin is still blocked by SSRF guard.
      await assert.rejects(
        fetchHttpResourceBuffer(`${baseUrl}/api/media/avatar.png`, { allowedOrigins: [] }),
        /Blocked resource URL/
      )
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
