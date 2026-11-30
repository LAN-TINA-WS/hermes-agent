// A turn that ends WITHOUT its message.complete (turn crash, reconnect gap,
// steer race) used to leave its streaming bubble pending:true forever. The
// next user message then landed after it, stranding a live thinking indicator
// mid-transcript — the dither block anywhere but the tail. session.info
// running=false is the turn's finally-block signal and the only settle edge
// those paths still emit, so it must finalize the bubble.
import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import { useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $currentUsage, setCurrentUsage } from '@/store/session'
import { $subagentsBySession } from '@/store/subagents'
import type { RpcEvent } from '@/types/hermes'

import { STREAM_DELTA_FLUSH_MS } from './utils'

import { useMessageStream } from './index'

const SID = 'stale-pending-session'

let handleEvent: ((event: RpcEvent) => void) | null = null
let states: Map<string, ClientSessionState>

function Harness() {
  const activeSessionIdRef = useRef<string | null>(SID)
  const sessionStateByRuntimeIdRef = useRef(new Map<string, ClientSessionState>())
  const queryClientRef = useRef(new QueryClient())

  const stream = useMessageStream({
    activeSessionIdRef,
    hydrateFromStoredSession: vi.fn(async () => undefined),
    queryClient: queryClientRef.current,
    refreshHermesConfig: vi.fn(async () => undefined),
    refreshSessions: vi.fn(async () => undefined),
    sessionStateByRuntimeIdRef,
    updateSessionState: (sessionId, updater) => {
      const current = sessionStateByRuntimeIdRef.current.get(sessionId) ?? createClientSessionState()
      const next = updater(current)
      sessionStateByRuntimeIdRef.current.set(sessionId, next)

      return next
    }
  })

  useEffect(() => {
    handleEvent = stream.handleGatewayEvent
    states = sessionStateByRuntimeIdRef.current
  }, [stream.handleGatewayEvent])

  return null
}

async function mountHarness() {
  vi.useFakeTimers()
  render(<Harness />)
  await act(async () => {
    await Promise.resolve()
  })
}

const flushDeltas = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STREAM_DELTA_FLUSH_MS)
  })
}

const emit = (event: RpcEvent) => act(() => handleEvent?.(event))

describe('turn end without message.complete (session.info running=false)', () => {
  beforeEach(() => {
    handleEvent = null
    states = new Map()
  })

  afterEach(() => {
    cleanup()
    $subagentsBySession.set({})
    setCurrentUsage({ calls: 0, input: 0, output: 0, total: 0 })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('settles a streaming bubble that kept text', async () => {
    await mountHarness()

    emit({ session_id: SID, type: 'message.start', payload: {} })
    emit({ payload: { text: 'partial answer' }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    expect(states.get(SID)?.messages.at(-1)?.pending).toBe(true)

    emit({ payload: { running: false }, session_id: SID, type: 'session.info' })

    const state = states.get(SID)
    const tail = state?.messages.at(-1)

    expect(tail?.role).toBe('assistant')
    expect(tail?.pending).toBe(false)
    expect(tail?.parts).toEqual([{ type: 'text', text: 'partial answer' }])
    expect(state?.streamId).toBeNull()
    expect(state?.busy).toBe(false)
  })

  it('drops an empty streaming placeholder instead of stranding it', async () => {
    await mountHarness()

    emit({ session_id: SID, type: 'message.start', payload: {} })
    // A tool row seeds the bubble but no text ever arrives.
    emit({
      payload: { args: { command: 'true' }, name: 'terminal', tool_id: 't1' },
      session_id: SID,
      type: 'tool.start'
    })
    emit({
      payload: { name: 'terminal', result: 'ok', tool_id: 't1' },
      session_id: SID,
      type: 'tool.complete'
    })

    emit({ payload: { running: false }, session_id: SID, type: 'session.info' })

    const state = states.get(SID)

    // Same math as Stop: an empty-text placeholder is dropped, nothing stays
    // pending, and the stream binding is released.
    expect(state?.messages.every(message => !message.pending)).toBe(true)
    expect(state?.streamId).toBeNull()
  })

  it('settles busy=false when session.info running=false follows server confirmation before first payload', async () => {
    await mountHarness()

    // Optimistic submit sets awaitingResponse=true, sawAssistantPayload=false, turnConfirmedByServer=false.
    states.set(SID, {
      ...createClientSessionState(),
      awaitingResponse: true,
      busy: true,
      sawAssistantPayload: false,
      turnConfirmedByServer: false,
      turnStartedAt: Date.now()
    })

    // A pre-submit stale running=false (< 5s, unconfirmed) is still suppressed.
    emit({ payload: { running: false }, session_id: SID, type: 'session.info' })
    expect(states.get(SID)?.busy).toBe(true)

    // Server confirms turn started, then message.complete drops before any text payload.
    emit({ payload: { running: true }, session_id: SID, type: 'session.info' })
    expect(states.get(SID)?.turnConfirmedByServer).toBe(true)

    emit({ payload: { running: false }, session_id: SID, type: 'session.info' })
    expect(states.get(SID)?.busy).toBe(false)
    expect(states.get(SID)?.awaitingResponse).toBe(false)
    expect(states.get(SID)?.turnConfirmedByServer).toBe(false)
  })

  it('settles busy=false after 5s even if server confirmation and message.complete both drop', async () => {
    await mountHarness()

    states.set(SID, {
      ...createClientSessionState(),
      awaitingResponse: true,
      busy: true,
      sawAssistantPayload: false,
      turnConfirmedByServer: false,
      turnStartedAt: Date.now()
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500)
    })

    emit({ payload: { running: false }, session_id: SID, type: 'session.info' })
    expect(states.get(SID)?.busy).toBe(false)
    expect(states.get(SID)?.awaitingResponse).toBe(false)
  })

  it('clears state.interrupted when cancelled turn settles via session.info running=false or message.complete', async () => {
    await mountHarness()

    states.set(SID, {
      ...createClientSessionState(),
      busy: false,
      interrupted: true
    })

    emit({ payload: { running: false }, session_id: SID, type: 'session.info' })
    expect(states.get(SID)?.interrupted).toBe(false)

    // Also verify message.complete clears interrupted.
    states.set(SID, {
      ...createClientSessionState(),
      busy: false,
      interrupted: true
    })

    emit({ payload: { text: 'late cancelled output' }, session_id: SID, type: 'message.complete' })
    expect(states.get(SID)?.interrupted).toBe(false)
    expect(states.get(SID)?.busy).toBe(false)
  })

  it('keeps ingesting background subagent progress/complete events and autonomous wakeup turns after Stop', async () => {
    await mountHarness()

    states.set(SID, {
      ...createClientSessionState(),
      busy: false,
      interrupted: true
    })

    // Background subagent events must NOT be blocked by state.interrupted.
    emit({
      payload: { goal: 'bg research', status: 'running', subagent_id: 'sub-bg-1', tool_name: 'web_search' },
      session_id: SID,
      type: 'subagent.start'
    })
    emit({
      payload: { status: 'completed', subagent_id: 'sub-bg-1', summary: 'found answer' },
      session_id: SID,
      type: 'subagent.complete'
    })

    expect($subagentsBySession.get()[SID]?.find(s => s.id === 'sub-bg-1')).toMatchObject({
      status: 'completed',
      summary: 'found answer'
    })

    // A stale message.start WITHOUT payload.user is still ignored while interrupted.
    emit({ payload: {}, session_id: SID, type: 'message.start' })
    expect(states.get(SID)?.interrupted).toBe(true)
    expect(states.get(SID)?.busy).toBe(false)

    // An autonomous wakeup message.start WITH payload.user clears interrupted and starts the turn!
    emit({
      payload: { user: '[Background task completed] Report findings' },
      session_id: SID,
      type: 'message.start'
    })
    expect(states.get(SID)?.interrupted).toBe(false)
    expect(states.get(SID)?.busy).toBe(true)
    expect(states.get(SID)?.turnConfirmedByServer).toBe(true)
    expect(states.get(SID)?.messages.at(-1)?.role).toBe('user')
  })

  it('updates per-session state.usage on session.info for both foreground and background sessions', async () => {
    await mountHarness()

    // Background session: updates per-session state.usage without clobbering foreground $currentUsage.
    emit({
      payload: { usage: { calls: 2, context_used: 12_000, input: 8_000, output: 4_000, total: 12_000 } },
      session_id: 'bg-tile-session',
      type: 'session.info'
    })

    expect(states.get('bg-tile-session')?.usage).toMatchObject({
      calls: 2,
      context_used: 12_000,
      total: 12_000
    })
    expect($currentUsage.get().total).toBe(0)

    // Foreground session: updates BOTH per-session state.usage and $currentUsage.
    emit({
      payload: { usage: { calls: 5, context_used: 30_000, input: 20_000, output: 10_000, total: 30_000 } },
      session_id: SID,
      type: 'session.info'
    })

    expect(states.get(SID)?.usage).toMatchObject({
      calls: 5,
      context_used: 30_000,
      total: 30_000
    })
    expect($currentUsage.get().total).toBe(30_000)
  })
})
