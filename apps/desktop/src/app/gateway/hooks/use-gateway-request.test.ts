import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesGateway } from '@/hermes'
import * as gatewayStore from '@/store/gateway'
import { $activeGatewayProfile } from '@/store/profile'
import { $gatewayState, setConnection } from '@/store/session'

import { useGatewayRequest } from './use-gateway-request'

const { $gateway } = gatewayStore

const fakeGateway = { connectionState: 'open' } as unknown as HermesGateway

beforeEach(() => {
  $gateway.set(null)
  $gatewayState.set('idle')
  $activeGatewayProfile.set('default')
  setConnection(null)
})

afterEach(() => {
  cleanup()
  $gateway.set(null)
  $gatewayState.set('idle')
  $activeGatewayProfile.set('default')
  setConnection(null)
  vi.restoreAllMocks()
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
})

describe('useGatewayRequest', () => {
  // The composer's `/` completions only exist when ChatBar receives a non-null
  // gateway PROP. `gatewayRef` is populated by a subscription effect, so it is
  // still null on the first render — a surface that read the ref while
  // rendering (session tiles / ⌘T tabs) shipped `gateway={null}` and silently
  // lost slash completions. The returned `gateway` value must be live
  // immediately so that never happens again.
  it('exposes the live gateway on the first render, before effects run', () => {
    $gateway.set(fakeGateway)

    const { result } = renderHook(() => useGatewayRequest())

    expect(result.current.gateway).toBe(fakeGateway)
  })

  it('tracks the gateway when the active socket changes', () => {
    const { result } = renderHook(() => useGatewayRequest())

    expect(result.current.gateway).toBeNull()

    act(() => $gateway.set(fakeGateway))

    expect(result.current.gateway).toBe(fakeGateway)
  })

  it('T5-P0-7: retries after synchronous socket close before React useEffect flushes $gatewayState', async () => {
    let rejectFirst!: (err: Error) => void
    const stateListeners = new Set<(state: 'idle' | 'connecting' | 'open' | 'closed' | 'error') => void>()

    const mockGateway = {
      connectionState: 'open' as 'idle' | 'connecting' | 'open' | 'closed' | 'error',
      onState: vi.fn((fn: (state: 'idle' | 'connecting' | 'open' | 'closed' | 'error') => void) => {
        stateListeners.add(fn)
        fn(mockGateway.connectionState)

        return () => stateListeners.delete(fn)
      }),
      connect: vi.fn(async () => {
        mockGateway.connectionState = 'open'
        $gatewayState.set('open')
        for (const fn of stateListeners) {
          fn('open')
        }
      }),
      request: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirst = reject
            })
        )
        .mockResolvedValueOnce({ session_id: 'rt-recovered' })
    }

    const desktop = {
      getConnection: vi.fn(async () => ({
        authMode: 'token' as const,
        baseUrl: 'http://127.0.0.1:8787',
        profile: 'default',
        token: 'tok',
        wsUrl: 'ws://127.0.0.1:8787/api/ws?token=tok'
      })),
      getGatewayWsUrl: vi.fn(async () => 'ws://127.0.0.1:8787/api/ws?token=fresh')
    }
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    $gateway.set(mockGateway as unknown as HermesGateway)
    $gatewayState.set('open')

    const { result } = renderHook(() => useGatewayRequest())

    const callPromise = result.current.requestGateway<{ session_id: string }>('session.resume', { session_id: 's1' })

    // Simulate JsonRpcGatewayClient close handler synchronously without React re-rendering:
    // connectionState and $gatewayState flip to 'closed', then rejectAllPending rejects.
    mockGateway.connectionState = 'closed'
    $gatewayState.set('closed')
    rejectFirst(new Error('Hermes gateway connection closed'))

    const res = await callPromise

    expect(res).toEqual({ session_id: 'rt-recovered' })
    expect(desktop.getConnection).toHaveBeenCalledWith('default')
    expect(mockGateway.connect).toHaveBeenCalledWith('ws://127.0.0.1:8787/api/ws?token=fresh')
    expect(mockGateway.request).toHaveBeenCalledTimes(2)
  })

  it('T5-P0-7: concurrent callers share the in-flight reconnect promise', async () => {
    let resolveConn!: (conn: {
      authMode: 'token'
      baseUrl: string
      profile: string
      token: string
      wsUrl: string
    }) => void

    const mockGateway = {
      connectionState: 'closed' as 'open' | 'closed',
      connect: vi.fn(async () => {
        mockGateway.connectionState = 'open'
      }),
      request: vi.fn(async () => {
        if (mockGateway.connectionState !== 'open') {
          throw new Error('Hermes gateway is not connected')
        }

        return { ok: true }
      })
    }

    const desktop = {
      getConnection: vi.fn(
        () =>
          new Promise(resolve => {
            resolveConn = resolve
          })
      )
    }
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    $gateway.set(mockGateway as unknown as HermesGateway)
    $gatewayState.set('closed')

    const { result } = renderHook(() => useGatewayRequest())

    const p1 = result.current.requestGateway('m1')
    const p2 = result.current.requestGateway('m2')

    await Promise.resolve()
    resolveConn({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:8787',
      profile: 'default',
      token: 't',
      wsUrl: 'ws://127.0.0.1:8787/ws?token=t'
    })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ ok: true })
    expect(r2).toEqual({ ok: true })
    expect(desktop.getConnection).toHaveBeenCalledTimes(1)
    expect(mockGateway.connect).toHaveBeenCalledTimes(1)
  })

  it('T5-P0-7: routes secondary profile retries to ensureActiveGatewayOpen()', async () => {
    const primaryMock = {
      connectionState: 'closed',
      request: vi.fn().mockRejectedValueOnce(new Error('Hermes gateway connection closed'))
    }
    const secondaryRecovered = {
      connectionState: 'open',
      request: vi.fn().mockResolvedValueOnce({ secondary: true })
    }

    vi.spyOn(gatewayStore, 'isActivePrimary').mockReturnValue(false)
    const ensureActiveSpy = vi
      .spyOn(gatewayStore, 'ensureActiveGatewayOpen')
      .mockResolvedValue(secondaryRecovered as unknown as HermesGateway)

    $gateway.set(primaryMock as unknown as HermesGateway)
    const { result } = renderHook(() => useGatewayRequest())

    const res = await result.current.requestGateway('ping')
    expect(res).toEqual({ secondary: true })
    expect(ensureActiveSpy).toHaveBeenCalledTimes(1)
  })

  it('T5-P0-7: surfaces OAuth reauth error from failed reconnect instead of connection closed error', async () => {
    const mockGateway = {
      connectionState: 'closed',
      connect: vi.fn(),
      request: vi.fn().mockRejectedValueOnce(new Error('Hermes gateway connection closed'))
    }

    const desktop = {
      getConnection: vi.fn(async () => ({
        authMode: 'oauth' as const,
        baseUrl: 'https://hermes.example.com',
        profile: 'default',
        wsUrl: 'wss://hermes.example.com/ws'
      })),
      getGatewayWsUrl: vi.fn(async () => ({
        error: '401 Unauthorized: sign in again',
        needsOauthLogin: true,
        ok: false as const
      }))
    }
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    $gateway.set(mockGateway as unknown as HermesGateway)
    const { result } = renderHook(() => useGatewayRequest())

    await expect(result.current.requestGateway('session.list')).rejects.toThrow(/401|sign in/i)
  })

  it('T5-P0-7: waits for an already-connecting socket to open before retrying', async () => {
    const stateListeners = new Set<(state: 'idle' | 'connecting' | 'open' | 'closed' | 'error') => void>()
    const mockGateway = {
      connectionState: 'connecting' as 'idle' | 'connecting' | 'open' | 'closed' | 'error',
      onState: vi.fn((fn: (state: 'idle' | 'connecting' | 'open' | 'closed' | 'error') => void) => {
        stateListeners.add(fn)
        fn(mockGateway.connectionState)

        return () => stateListeners.delete(fn)
      }),
      connect: vi.fn(async () => undefined),
      request: vi
        .fn()
        .mockRejectedValueOnce(new Error('Hermes gateway is not connected'))
        .mockResolvedValueOnce({ ok: 'after-connecting' })
    }

    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      getConnection: vi.fn()
    }

    $gateway.set(mockGateway as unknown as HermesGateway)
    const { result } = renderHook(() => useGatewayRequest())

    const promise = result.current.requestGateway('session.resume')

    await Promise.resolve()
    mockGateway.connectionState = 'open'
    for (const fn of stateListeners) {
      fn('open')
    }

    await expect(promise).resolves.toEqual({ ok: 'after-connecting' })
    expect(mockGateway.connect).not.toHaveBeenCalled()
  })
})
