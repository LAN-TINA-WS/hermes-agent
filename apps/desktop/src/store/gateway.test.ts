import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  $gateway,
  closeSecondaryGateways,
  ensureGatewayForProfile,
  openGatewayForProfile,
  pruneSecondaryGateways,
  setPrimaryGateway
} from '@/store/gateway'
import { $gatewayState } from '@/store/session'

type Listener = (ev: unknown) => void

class FakeWebSocket {
  static OPEN = 1
  static CLOSED = 3
  static mode: 'open' | 'fail' = 'open'
  static instances: FakeWebSocket[] = []

  readyState = 0
  private listeners: Record<string, Set<Listener>> = {}

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
    const willOpen = FakeWebSocket.mode === 'open'

    setTimeout(() => {
      if (willOpen) {
        this.readyState = FakeWebSocket.OPEN
        this.emit('open', {})
      } else {
        this.readyState = FakeWebSocket.CLOSED
        this.emit('error', {})
      }
    }, 0)
  }

  addEventListener(type: string, fn: Listener) {
    ;(this.listeners[type] ??= new Set()).add(fn)
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners[type]?.delete(fn)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
    this.emit('close', {})
  }

  private emit(type: string, ev: unknown) {
    for (const fn of this.listeners[type] ?? []) {
      fn(ev)
    }
  }
}

const originalWebSocket = globalThis.WebSocket

describe('store/gateway T5-P1-5 prewarm & connectPromise deduplication', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWebSocket.mode = 'open'
    FakeWebSocket.instances = []
    ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
    closeSecondaryGateways()
    setPrimaryGateway(null, 'default')
    $gateway.set(null)
    $gatewayState.set('idle')
  })

  afterEach(() => {
    closeSecondaryGateways()
    setPrimaryGateway(null, 'default')
    $gateway.set(null)
    $gatewayState.set('idle')
    vi.useRealTimers()
    vi.restoreAllMocks()
    ;(globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket
    delete (window as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('hover prewarm failure does NOT trigger scheduleReconnect and cleans up failed entry', async () => {
    FakeWebSocket.mode = 'fail'
    const getConnection = vi.fn(async (profile?: string) => ({
      authMode: 'token' as const,
      baseUrl: `http://127.0.0.1:9000`,
      profile: profile ?? 'dead-profile',
      token: 'tok',
      wsUrl: `ws://127.0.0.1:9000/ws?token=tok`
    }))
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      getConnection,
      getGatewayWsUrl: vi.fn(async () => 'ws://127.0.0.1:9000/ws?token=tok')
    }

    const prewarmPromise = openGatewayForProfile('dead-profile')
    const assertion = expect(prewarmPromise).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    await assertion

    // Advance 60s — speculative hover failure must NOT start a reconnect backoff loop.
    await vi.advanceTimersByTimeAsync(60_000)

    expect(getConnection).toHaveBeenCalledTimes(1)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('hover prewarm in-flight -> click promotes wantOpen and dedupes connectPromise', async () => {
    let resolveConn!: (conn: {
      authMode: 'token'
      baseUrl: string
      profile: string
      token: string
      wsUrl: string
    }) => void
    const getConnection = vi.fn(
      () =>
        new Promise(resolve => {
          resolveConn = resolve
        })
    )
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      getConnection,
      getGatewayWsUrl: vi.fn(async () => 'ws://127.0.0.1:9001/ws?token=tok'),
      touchBackend: vi.fn(async () => undefined)
    }

    const hoverPromise = openGatewayForProfile('work')
    const clickPromise = ensureGatewayForProfile('work')

    await Promise.resolve()
    resolveConn({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:9001',
      profile: 'work',
      token: 'tok',
      wsUrl: 'ws://127.0.0.1:9001/ws?token=tok'
    })

    await vi.advanceTimersByTimeAsync(0)
    await Promise.all([hoverPromise, clickPromise])

    expect(getConnection).toHaveBeenCalledTimes(1)
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect($gateway.get()).not.toBeNull()
    expect($gatewayState.get()).toBe('open')
  })

  it('promoted hover prewarm failure DOES schedule reconnect because click set wantOpen = true', async () => {
    FakeWebSocket.mode = 'fail'
    let resolveConn!: (conn: {
      authMode: 'token'
      baseUrl: string
      profile: string
      token: string
      wsUrl: string
    }) => void
    const getConnection = vi.fn(
      () =>
        new Promise(resolve => {
          resolveConn = resolve
        })
    )
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      getConnection,
      getGatewayWsUrl: vi.fn(async () => 'ws://127.0.0.1:9002/ws?token=tok')
    }

    const hoverPromise = openGatewayForProfile('flaky')
    const clickPromise = ensureGatewayForProfile('flaky')

    await Promise.resolve()
    resolveConn({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:9002',
      profile: 'flaky',
      token: 'tok',
      wsUrl: 'ws://127.0.0.1:9002/ws?token=tok'
    })

    const hoverAssertion = expect(hoverPromise).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    await hoverAssertion
    await clickPromise

    // Now make reconnect succeed and advance backoff timer.
    FakeWebSocket.mode = 'open'
    getConnection.mockImplementation(async () => ({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:9002',
      profile: 'flaky',
      token: 'tok',
      wsUrl: 'ws://127.0.0.1:9002/ws?token=tok'
    }))

    await vi.advanceTimersByTimeAsync(5_000)

    expect(FakeWebSocket.instances.length).toBeGreaterThan(1)
    expect($gatewayState.get()).toBe('open')
  })

  it('spares actively connecting secondary during pruneSecondaryGateways before setActive runs', async () => {
    let resolveConn!: (conn: {
      authMode: 'token'
      baseUrl: string
      profile: string
      token: string
      wsUrl: string
    }) => void
    const getConnection = vi.fn(
      () =>
        new Promise(resolve => {
          resolveConn = resolve
        })
    )
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      getConnection,
      getGatewayWsUrl: vi.fn(async () => 'ws://127.0.0.1:9003/ws?token=tok')
    }

    const switchPromise = ensureGatewayForProfile('work')
    await Promise.resolve()

    // Background recomputeKeptGateways runs with empty keep-set while activeKey is still 'default'.
    pruneSecondaryGateways(new Set())

    resolveConn({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:9003',
      profile: 'work',
      token: 'tok',
      wsUrl: 'ws://127.0.0.1:9003/ws?token=tok'
    })

    await vi.advanceTimersByTimeAsync(0)
    await switchPromise

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeWebSocket.instances[0].readyState).toBe(FakeWebSocket.OPEN)
    expect($gatewayState.get()).toBe('open')
  })
})
