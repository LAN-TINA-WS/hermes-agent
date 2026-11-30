// connect() must reject before WebSocket coerces garbage into
// `ws://<origin>/[object%20Object]` (#68250 stale-emit boot loop).

import { JsonRpcGatewayClient } from '@hermes/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeSocket {
  static OPEN = 1
  readyState = 0
  addEventListener = vi.fn((type: string, handler: () => void) => {
    if (type === 'open') {
      setTimeout(() => {
        this.readyState = FakeSocket.OPEN
        handler()
      }, 0)
    }
  })
  removeEventListener = vi.fn()
  close = vi.fn()
  send = vi.fn()
}

describe('JsonRpcGatewayClient connect() URL guard', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeSocket) // jsdom has none; class reads WebSocket.OPEN
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rejects a non-string IPC result object', async () => {
    const client = new JsonRpcGatewayClient()
    await expect(client.connect({ ok: true, wsUrl: 'ws://127.0.0.1:1/api/ws' } as unknown as string)).rejects.toThrow(
      /requires a ws:\/\/ or wss:\/\/ URL string, got type "object"/
    )
  })

  it('rejects a non-ws URL string', async () => {
    const client = new JsonRpcGatewayClient()
    await expect(client.connect('http://127.0.0.1:1234/api/ws')).rejects.toThrow(
      /requires a ws:\/\/ or wss:\/\/ URL string/
    )
  })

  it('rejects a malformed ws URL before opening a socket', async () => {
    const client = new JsonRpcGatewayClient()
    await expect(client.connect('ws://')).rejects.toThrow(/requires a ws:\/\/ or wss:\/\/ URL string/)
    expect(client.connectionState).toBe('idle')
  })

  it('keeps connection state idle on rejection', async () => {
    const client = new JsonRpcGatewayClient()
    await client.connect(undefined as unknown as string).catch(() => undefined)
    expect(client.connectionState).toBe('idle')
  })

  it('accepts ws:// and wss://', async () => {
    for (const url of ['ws://127.0.0.1:1234/api/ws?token=t', 'wss://gw.example.com/api/ws?ticket=t']) {
      const client = new JsonRpcGatewayClient({ socketFactory: () => new FakeSocket() as unknown as WebSocket })
      await client.connect(url)
      expect(client.connectionState).toBe('open')
    }
  })
})

class ManualSocket {
  static OPEN = 1
  readyState = 0
  private listeners = new Map<string, Set<(event?: unknown) => void>>()

  addEventListener = vi.fn((type: string, handler: (event?: unknown) => void) => {
    const set = this.listeners.get(type) ?? new Set()
    set.add(handler)
    this.listeners.set(type, set)
  })

  removeEventListener = vi.fn((type: string, handler: (event?: unknown) => void) => {
    this.listeners.get(type)?.delete(handler)
  })

  close = vi.fn(() => {
    this.readyState = 3
  })

  send = vi.fn()

  emit(type: string, event?: unknown) {
    if (type === 'open') {
      this.readyState = ManualSocket.OPEN
    }

    for (const handler of [...(this.listeners.get(type) ?? [])]) {
      handler(event)
    }
  }
}

describe('JsonRpcGatewayClient connect() timeout and concurrency guards', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', ManualSocket)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('close() cancels a superseded connect timeout so a healthy reconnect never wedges in error', async () => {
    const sockets: ManualSocket[] = []

    const client = new JsonRpcGatewayClient({
      connectTimeoutMs: 5_000,
      socketFactory: () => {
        const sock = new ManualSocket()
        sockets.push(sock)

        return sock as unknown as WebSocket
      }
    })

    const firstAttempt = client.connect('ws://127.0.0.1:1111/api/ws')
    expect(client.connectionState).toBe('connecting')
    expect(sockets).toHaveLength(1)

    // Supersede the first attempt before its timeout elapses.
    client.close()
    await expect(firstAttempt).rejects.toThrow(/WebSocket closed/)
    expect(client.connectionState).toBe('closed')

    // Reconnect succeeds on socket 2.
    const secondAttempt = client.connect('ws://127.0.0.1:2222/api/ws')
    expect(sockets).toHaveLength(2)
    sockets[1]!.emit('open')
    await secondAttempt
    expect(client.connectionState).toBe('open')

    // Advance well past the first attempt's 5s timeout — state MUST stay 'open'.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(client.connectionState).toBe('open')
  })

  it('concurrent connect() while connecting awaits the active handshake instead of returning early', async () => {
    const sockets: ManualSocket[] = []

    const client = new JsonRpcGatewayClient({
      connectTimeoutMs: 5_000,
      socketFactory: () => {
        const sock = new ManualSocket()
        sockets.push(sock)

        return sock as unknown as WebSocket
      }
    })

    const p1 = client.connect('ws://127.0.0.1:1111/api/ws')
    let secondResolved = false

    const p2 = client.connect('ws://127.0.0.1:1111/api/ws').then(() => {
      secondResolved = true
    })

    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    expect(secondResolved).toBe(false)

    sockets[0]!.emit('open')
    await Promise.all([p1, p2])
    expect(secondResolved).toBe(true)
    expect(client.connectionState).toBe('open')
  })

  it('syncs state back to open if socket is already OPEN when connect() is called', async () => {
    const sock = new ManualSocket()

    const client = new JsonRpcGatewayClient({
      connectTimeoutMs: 5_000,
      socketFactory: () => sock as unknown as WebSocket
    })

    const p = client.connect('ws://127.0.0.1:1111/api/ws')
    sock.emit('open')
    await p

    // Simulate drifted internal state while the underlying socket stayed OPEN.
    ;(client as unknown as { state: string }).state = 'error'
    expect(client.connectionState).toBe('error')

    await client.connect('ws://127.0.0.1:1111/api/ws')
    expect(client.connectionState).toBe('open')
  })
})
