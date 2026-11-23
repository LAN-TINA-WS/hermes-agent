import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { $changeEventsAvailable, notifySessionsChanged } from '@/store/live-sync'
import {
  $attentionSessionIds,
  $sessionStates,
  $stalledSessionIds,
  $workingSessionIds,
  clearAllSessionStates,
  publishSessionState,
  SESSION_WATCHDOG_TIMEOUT_MS
} from '@/store/session-states'
import { $waitStatusBySession, setSessionWaitStatus } from '@/store/wait-status'

import {
  rehydrateLiveSessionStatuses,
  resetLiveRuntimeTracking,
  useBackgroundSync
} from './use-background-sync'

describe('rehydrateLiveSessionStatuses', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    resetLiveRuntimeTracking()
    clearAllSessionStates()
    $waitStatusBySession.set({})
    $changeEventsAvailable.set(false)
  })

  it('restores running sessions after reconnect without opening them', () => {
    const now = 1_800_000_000_000

    rehydrateLiveSessionStatuses(
      {
        sessions: [
          {
            id: 'runtime-overnight',
            last_active: (now - SESSION_WATCHDOG_TIMEOUT_MS - 1_000) / 1000,
            session_key: 'overnight-exam-learning',
            status: 'working'
          },
          {
            id: 'runtime-cleanup',
            last_active: now / 1000,
            session_key: 'temporary-file-cleanup',
            status: 'working'
          }
        ]
      },
      now
    )

    expect($workingSessionIds.get()).toEqual(['overnight-exam-learning', 'temporary-file-cleanup'])
    expect($stalledSessionIds.get()).toEqual(['overnight-exam-learning'])
    expect($attentionSessionIds.get()).toEqual([])
  })

  it('restores a waiting turn as working and needing attention', () => {
    rehydrateLiveSessionStatuses({
      sessions: [{ id: 'runtime-needs-user', session_key: 'needs-user', status: 'waiting' }]
    })

    expect($workingSessionIds.get()).toEqual(['needs-user'])
    expect($attentionSessionIds.get()).toEqual(['needs-user'])
    expect($stalledSessionIds.get()).toEqual([])
  })

  it('ignores idle, starting, and malformed live-session rows', () => {
    rehydrateLiveSessionStatuses({
      sessions: [
        { id: 'runtime-idle', session_key: 'idle-session', status: 'idle' },
        { id: 'runtime-starting', session_key: 'starting-session', status: 'starting' },
        { id: 'runtime-malformed', status: 'working' }
      ]
    })

    expect($workingSessionIds.get()).toEqual([])
    expect($attentionSessionIds.get()).toEqual([])
    expect($stalledSessionIds.get()).toEqual([])
  })

  it('T5-P0-6 & T5-P2-3: stamps profile and clears awaitingResponse, streamId, turnStartedAt, and waitStatus when !working', () => {
    publishSessionState('rt-1', {
      ...createClientSessionState('s1'),
      awaitingResponse: true,
      busy: true,
      streamId: 'assistant-stream-1',
      turnStartedAt: 12345
    })
    setSessionWaitStatus('rt-1', 'Retrying...')

    rehydrateLiveSessionStatuses(
      {
        sessions: [{ id: 'rt-1', session_key: 's1', status: 'idle' }]
      },
      Date.now(),
      'work'
    )

    expect($sessionStates.get()['rt-1']).toMatchObject({
      awaitingResponse: false,
      busy: false,
      needsInput: false,
      profile: 'work',
      streamId: null,
      turnStartedAt: null
    })
    expect($waitStatusBySession.get()['rt-1']).toBeUndefined()

    // Also clears stale turn flags even if busy was already false.
    publishSessionState('rt-2', {
      ...createClientSessionState('s2', [], 'work'),
      awaitingResponse: true,
      busy: false,
      streamId: 'assistant-stream-2',
      turnStartedAt: 99999
    })
    setSessionWaitStatus('rt-2', 'Rate limited')

    rehydrateLiveSessionStatuses(
      {
        sessions: [{ id: 'rt-2', session_key: 's2', status: 'starting' }]
      },
      Date.now(),
      'work'
    )

    expect($sessionStates.get()['rt-2']).toMatchObject({
      awaitingResponse: false,
      busy: false,
      profile: 'work',
      streamId: null,
      turnStartedAt: null
    })
    expect($waitStatusBySession.get()['rt-2']).toBeUndefined()
  })

  it('T5-P2-3: preserves awaitingResponse/streamId/turnStartedAt/waitStatus when status is working and clears waitStatus on vanish-reap', () => {
    publishSessionState('rt-live', {
      ...createClientSessionState('s-live', [], 'work'),
      awaitingResponse: true,
      busy: true,
      streamId: 'assistant-stream-live',
      turnStartedAt: 54321
    })
    setSessionWaitStatus('rt-live', '429 backoff')

    rehydrateLiveSessionStatuses(
      {
        sessions: [{ id: 'rt-live', session_key: 's-live', status: 'working' }]
      },
      Date.now(),
      'work'
    )

    expect($sessionStates.get()['rt-live']).toMatchObject({
      awaitingResponse: true,
      busy: true,
      streamId: 'assistant-stream-live',
      turnStartedAt: 54321
    })
    expect($waitStatusBySession.get()['rt-live']?.text).toBe('429 backoff')

    // Next poll omits rt-live -> vanish-reap clears busy flags AND waitStatus.
    rehydrateLiveSessionStatuses({ sessions: [] }, Date.now(), 'work')

    expect($sessionStates.get()['rt-live']).toMatchObject({
      awaitingResponse: false,
      busy: false,
      needsInput: false,
      streamId: null,
      turnStartedAt: null
    })
    expect($waitStatusBySession.get()['rt-live']).toBeUndefined()
  })
})

describe('useBackgroundSync T5-P2-3 ($sessionsChangeTick listener without effect teardown)', () => {
  afterEach(() => {
    cleanup()
    resetLiveRuntimeTracking()
    clearAllSessionStates()
    $changeEventsAvailable.set(false)
    vi.restoreAllMocks()
  })

  it('does not discard slow in-flight session.active_list RPC on sessions.changed and queues one trailing refresh', async () => {
    $changeEventsAvailable.set(true)

    const resolvers: Array<(value: { sessions: Array<{ id: string; session_key: string; status: 'working' }> }) => void> =
      []
    const requestGateway = vi.fn(
      <T,>(_method: string) =>
        new Promise<T>(resolve => {
          resolvers.push(resolve as never)
        })
    )

    function HookHarness() {
      useBackgroundSync({
        activeGatewayProfile: 'work',
        activeIsMessaging: false,
        activeSessionId: null,
        freshDraftReady: false,
        gatewayState: 'open',
        refreshActiveMessagingTranscript: vi.fn(),
        refreshCronJobs: vi.fn(),
        refreshCurrentModel: vi.fn(),
        refreshHermesConfig: vi.fn(),
        refreshMessagingSessions: vi.fn(),
        refreshSessions: vi.fn(),
        requestGateway: requestGateway as never
      })

      return null
    }

    render(createElement(HookHarness))

    expect(requestGateway.mock.calls.filter(([m]) => m === 'session.active_list')).toHaveLength(1)

    // Emit sessions.changed multiple times while the first slow RPC is still in flight.
    act(() => {
      notifySessionsChanged()
      notifySessionsChanged()
    })

    // Still only 1 in-flight call (no effect teardown cancelling it).
    expect(requestGateway.mock.calls.filter(([m]) => m === 'session.active_list')).toHaveLength(1)

    // Resolve first RPC -> its result MUST apply (not be dropped by cancelled=true).
    await act(async () => {
      resolvers[0]({ sessions: [{ id: 'rt-1', session_key: 's-1', status: 'working' }] })
      await Promise.resolve()
    })

    expect($sessionStates.get()['rt-1']?.busy).toBe(true)
    expect($sessionStates.get()['rt-1']?.profile).toBe('work')

    // Exactly one trailing follow-up RPC was dispatched for the coalesced ticks.
    expect(requestGateway.mock.calls.filter(([m]) => m === 'session.active_list')).toHaveLength(2)

    await act(async () => {
      resolvers[1]({ sessions: [] })
      await Promise.resolve()
    })

    expect($sessionStates.get()['rt-1']?.busy).toBe(false)
  })
})
