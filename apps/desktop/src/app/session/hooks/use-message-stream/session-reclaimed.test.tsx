import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $sessionStates, $sessionTiles, publishSessionState } from '@/store/session-states'
import type { RpcEvent } from '@/types/hermes'

import { useMessageStream } from './index'

// `session.reclaimed`: the backend tore down a live session we're still
// holding (idle TTL, LRU cap, WS-orphan reap). Before this event the runtime id
// stayed cached until something failed against it, which read to the user as
// the session vanishing rather than being reclaimed.

const ACTIVE_SID = 'session-active'
const ACTIVE_PROFILE = 'compass'
let handleEvent: ((event: RpcEvent) => void) | null = null
let queryClient: QueryClient

function Harness({
  evictSessionRuntime,
  onUpdateSessionState
}: {
  evictSessionRuntime?: (runtimeId: string) => void
  onUpdateSessionState?: (sessionId: string, storedSessionId?: string | null, profile?: string | null) => void
} = {}) {
  const activeSessionIdRef = useRef<string | null>(ACTIVE_SID)
  const sessionStateByRuntimeIdRef = useRef(new Map<string, ClientSessionState>())

  const stream = useMessageStream({
    activeGatewayProfile: ACTIVE_PROFILE,
    activeSessionIdRef,
    evictSessionRuntime,
    hydrateFromStoredSession: vi.fn(async () => undefined),
    queryClient,
    refreshHermesConfig: vi.fn<() => Promise<void>>(async () => undefined),
    refreshSessions: vi.fn<() => Promise<void>>(async () => undefined),
    sessionStateByRuntimeIdRef,
    updateSessionState: (sessionId, updater, storedSessionId, profile) => {
      onUpdateSessionState?.(sessionId, storedSessionId, profile)
      const current =
        sessionStateByRuntimeIdRef.current.get(sessionId) ??
        createClientSessionState(storedSessionId ?? null, [], profile ?? undefined)
      const next = updater(current)
      const stamped = profile && next.profile !== profile ? { ...next, profile } : next
      sessionStateByRuntimeIdRef.current.set(sessionId, stamped)

      return stamped
    }
  })

  useEffect(() => {
    handleEvent = stream.handleGatewayEvent
  }, [stream.handleGatewayEvent])

  return null
}

async function mountStream(props?: {
  evictSessionRuntime?: (runtimeId: string) => void
  onUpdateSessionState?: (sessionId: string, storedSessionId?: string | null, profile?: string | null) => void
}) {
  render(<Harness {...props} />)
  await waitFor(() => expect(handleEvent).not.toBeNull())
}

const reclaim = (sessionId: string, reason = 'ws_orphan_reap') =>
  act(() =>
    handleEvent!({
      payload: { reason, session_id: sessionId, stored_session_id: 'stored-1' },
      session_id: '',
      type: 'session.reclaimed'
    } as RpcEvent)
  )

beforeEach(() => {
  handleEvent = null
  queryClient = new QueryClient()
  $sessionStates.set({})
  $sessionTiles.set([])
})

afterEach(() => {
  cleanup()
  $sessionStates.set({})
  $sessionTiles.set([])
  vi.restoreAllMocks()
})

describe('session.reclaimed', () => {
  it('drops the cached state for the reclaimed runtime', async () => {
    await mountStream()
    publishSessionState('live-gone', createClientSessionState())
    expect($sessionStates.get()['live-gone']).toBeDefined()

    reclaim('live-gone')

    expect($sessionStates.get()['live-gone']).toBeUndefined()
  })

  it('leaves every other live session alone', async () => {
    await mountStream()
    publishSessionState('live-gone', createClientSessionState())
    publishSessionState('live-kept', createClientSessionState())

    reclaim('live-gone')

    // Both halves matter: the target went, the bystander stayed. Asserting
    // only the survivor would pass with no handler at all.
    expect($sessionStates.get()['live-gone']).toBeUndefined()
    expect($sessionStates.get()['live-kept']).toBeDefined()
  })

  it('ignores a payload with no runtime id instead of clearing everything', async () => {
    await mountStream()
    publishSessionState('live-a', createClientSessionState())
    publishSessionState('live-b', createClientSessionState())

    reclaim('')

    // A malformed/empty id must be a no-op, never a blanket wipe.
    expect(Object.keys($sessionStates.get()).sort()).toEqual(['live-a', 'live-b'])
  })

  it('drops the runtime regardless of which reclaim reason fired', async () => {
    for (const reason of ['idle_timeout', 'lru_evict', 'ws_orphan_reap']) {
      $sessionStates.set({})
      cleanup()
      handleEvent = null
      await mountStream()
      publishSessionState('live-gone', createClientSessionState())

      reclaim('live-gone', reason)

      expect($sessionStates.get()['live-gone'], reason).toBeUndefined()
    }
  })

  it('T5-P1-6: clears bound tile runtimeId on session.reclaimed without evictSessionRuntime', async () => {
    await mountStream()
    publishSessionState('live-gone', createClientSessionState('stored-1'))
    publishSessionState('live-kept', createClientSessionState('stored-2'))
    $sessionTiles.set([
      { storedSessionId: 'stored-1', runtimeId: 'live-gone' },
      { storedSessionId: 'stored-2', runtimeId: 'live-kept' }
    ])

    reclaim('live-gone')

    expect($sessionTiles.get()).toEqual([
      { storedSessionId: 'stored-1' },
      { storedSessionId: 'stored-2', runtimeId: 'live-kept' }
    ])
  })

  it('T5-P1-6: invokes evictSessionRuntime when provided on session.reclaimed', async () => {
    const evict = vi.fn()
    await mountStream({ evictSessionRuntime: evict })

    reclaim('live-gone')

    expect(evict).toHaveBeenCalledWith('live-gone')
  })

  it('T5-P0-6: forwards event.profile into updateSessionState for message.start, message.delta, clarify.request, approval.request', async () => {
    const onUpdate = vi.fn()
    await mountStream({ onUpdateSessionState: onUpdate })

    act(() => {
      handleEvent!({
        profile: 'work',
        session_id: 'rt-bg',
        type: 'message.start',
        payload: {}
      } as RpcEvent)
      handleEvent!({
        profile: 'work',
        session_id: 'rt-bg',
        type: 'message.delta',
        payload: { text: 'hello' }
      } as RpcEvent)
      handleEvent!({
        profile: 'work',
        session_id: 'rt-bg',
        type: 'clarify.request',
        payload: { request_id: 'req-1', question: 'Pick one?' }
      } as RpcEvent)
      handleEvent!({
        profile: 'work',
        session_id: 'rt-bg',
        type: 'approval.request',
        payload: { command: 'rm -rf /tmp/x', description: 'test' }
      } as RpcEvent)
    })

    expect(onUpdate).toHaveBeenCalledWith('rt-bg', undefined, 'work')
    expect(onUpdate.mock.calls.every(([, , prof]) => prof === 'work')).toBe(true)
  })
})
