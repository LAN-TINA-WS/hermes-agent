import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { type ChatMessage, textPart } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import type { RpcEvent } from '@/types/hermes'

import { useMessageStream } from './index'

const SID = 'session-row-id'

let handleEvent: ((event: RpcEvent) => void) | null = null
let sessionStates: Map<string, ClientSessionState>
let stateRefHandle: Map<string, ClientSessionState>
let hydrateMock: ReturnType<typeof vi.fn>

function Harness({
  initialMessages,
  initialStateOverrides
}: {
  initialMessages: ChatMessage[]
  initialStateOverrides?: Partial<ClientSessionState>
}) {
  const activeSessionIdRef = useRef<string | null>(SID)
  const sessionStateByRuntimeIdRef = useRef(
    new Map<string, ClientSessionState>([
      [SID, { ...createClientSessionState('stored-row-id', initialMessages), ...initialStateOverrides }]
    ])
  )
  const queryClientRef = useRef(new QueryClient())

  stateRefHandle = sessionStateByRuntimeIdRef.current

  const stream = useMessageStream({
    activeSessionIdRef,
    hydrateFromStoredSession: hydrateMock as never,
    queryClient: queryClientRef.current,
    refreshHermesConfig: vi.fn(async () => undefined),
    refreshSessions: vi.fn(async () => undefined),
    sessionStateByRuntimeIdRef,
    updateSessionState: (sessionId, updater, storedSessionId) => {
      const base = sessionStateByRuntimeIdRef.current.get(sessionId) ?? createClientSessionState()
      const current =
        storedSessionId !== undefined && storedSessionId !== base.storedSessionId ? { ...base, storedSessionId } : base
      const next = updater(current)
      sessionStateByRuntimeIdRef.current.set(sessionId, next)
      sessionStates.set(sessionId, next)

      return next
    }
  })

  useEffect(() => {
    handleEvent = stream.handleGatewayEvent
  }, [stream.handleGatewayEvent])

  return null
}

async function mountWith(initialMessages: ChatMessage[], initialStateOverrides?: Partial<ClientSessionState>) {
  hydrateMock = vi.fn(async () => undefined)
  sessionStates = new Map([
    [SID, { ...createClientSessionState('stored-row-id', initialMessages), ...initialStateOverrides }]
  ])
  render(<Harness initialMessages={initialMessages} initialStateOverrides={initialStateOverrides} />)
  await waitFor(() => expect(handleEvent).not.toBeNull())
}

function messages(): ChatMessage[] {
  return (sessionStates.get(SID) ?? stateRefHandle.get(SID))?.messages ?? []
}

describe('live user_row_id stamping on message.start / message.complete', () => {
  beforeEach(() => {
    handleEvent = null
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('stamps user_row_id from message.start onto the latest optimistic user turn and skips queued bubbles', async () => {
    await mountWith([
      { id: 'row-10-user', rowId: 10, role: 'user', parts: [textPart('older turn')] },
      { id: 'row-11-assistant', rowId: 11, role: 'assistant', parts: [textPart('older reply')] },
      { id: 'user-optimistic-1', role: 'user', parts: [textPart('live turn')] },
      { id: 'user-queued-session-row-id', role: 'user', rewindable: false, parts: [textPart('queued follow-up')] }
    ])

    act(() => {
      handleEvent!({
        payload: { user_row_id: 401 },
        session_id: SID,
        type: 'message.start'
      })
    })

    const afterStart = messages()
    expect(afterStart.find(m => m.id === 'row-10-user')?.rowId).toBe(10)
    expect(afterStart.find(m => m.id === 'user-optimistic-1')?.rowId).toBe(401)
    expect(afterStart.find(m => m.id === 'user-queued-session-row-id')?.rowId).toBeUndefined()

    // Duplicate user_row_id on message.complete is idempotent and does not overwrite older rows
    act(() => {
      handleEvent!({
        payload: { text: 'done', user_row_id: 401 },
        session_id: SID,
        type: 'message.complete'
      })
    })

    expect(messages().find(m => m.id === 'user-optimistic-1')?.rowId).toBe(401)
  })

  it('stamps user_row_id from message.complete when message.start omitted it, and ignores stale interrupted completions', async () => {
    await mountWith([{ id: 'user-optimistic-2', role: 'user', parts: [textPart('rewound turn')] }])

    act(() => {
      handleEvent!({ payload: {}, session_id: SID, type: 'message.start' })
    })
    expect(messages()[0].rowId).toBeUndefined()

    act(() => {
      handleEvent!({
        payload: { text: 'fresh reply', user_row_id: 505 },
        session_id: SID,
        type: 'message.complete'
      })
    })

    expect(messages().find(m => m.id === 'user-optimistic-2')?.rowId).toBe(505)
  })

  it('ignores stale message.complete user_row_id when the turn was interrupted', async () => {
    await mountWith([{ id: 'user-optimistic-3', role: 'user', parts: [textPart('cancelled turn')] }], {
      busy: true,
      interrupted: true
    })

    act(() => {
      handleEvent!({
        payload: { text: 'stale reply', user_row_id: 777 },
        session_id: SID,
        type: 'message.complete'
      })
    })

    expect(messages().find(m => m.id === 'user-optimistic-3')?.rowId).toBeUndefined()
  })

  it('does not mis-stamp Turn 1 user_row_id onto a queued redirect bubble after the streaming assistant, then promotes and stamps Turn 2', async () => {
    await mountWith(
      [
        { id: 'user-turn-1', role: 'user', parts: [textPart('turn 1')] },
        { id: 'assistant-stream-1', role: 'assistant', pending: true, parts: [textPart('working...')] },
        {
          id: 'user-redirect-queued-2',
          role: 'user',
          rewindable: false,
          parts: [textPart('queued turn 2')]
        }
      ],
      { busy: true, sawAssistantPayload: true, streamId: 'assistant-stream-1' }
    )

    act(() => {
      handleEvent!({
        payload: { text: 'turn 1 answer', user_row_id: 601 },
        session_id: SID,
        type: 'message.complete'
      })
    })

    expect(messages().find(m => m.id === 'user-turn-1')?.rowId).toBe(601)
    expect(messages().find(m => m.id === 'user-redirect-queued-2')?.rowId).toBeUndefined()

    // Even a plain user bubble positioned AFTER the completed streaming assistant is skipped by anchor
    await cleanup()
    await mountWith(
      [
        { id: 'user-turn-a', role: 'user', parts: [textPart('turn A')] },
        { id: 'assistant-stream-a', role: 'assistant', pending: true, parts: [textPart('streaming A')] },
        { id: 'user-plain-after-assistant', role: 'user', parts: [textPart('queued plain')] }
      ],
      { busy: true, sawAssistantPayload: true, streamId: 'assistant-stream-a' }
    )

    act(() => {
      handleEvent!({
        payload: { text: 'answer A', user_row_id: 611 },
        session_id: SID,
        type: 'message.complete'
      })
    })

    expect(messages().find(m => m.id === 'user-turn-a')?.rowId).toBe(611)
    expect(messages().find(m => m.id === 'user-plain-after-assistant')?.rowId).toBeUndefined()

    // Promoting queued redirect on Turn 2 message.start makes it rewindable and stamps Turn 2's row_id
    await cleanup()
    await mountWith([
      { id: 'user-turn-1', rowId: 601, role: 'user', parts: [textPart('turn 1')] },
      { id: 'assistant-1', role: 'assistant', parts: [textPart('turn 1 answer')] },
      {
        id: 'user-redirect-queued-2',
        role: 'user',
        rewindable: false,
        parts: [textPart('queued turn 2')]
      }
    ])

    act(() => {
      handleEvent!({
        payload: { user_row_id: 602 },
        session_id: SID,
        type: 'message.start'
      })
    })

    const promoted = messages().find(m => m.id === 'user-2')
    expect(promoted?.rewindable).toBeUndefined()
    expect(promoted?.rowId).toBe(602)
  })

  it('triggers post-compaction lineage hydration after mid-turn auto-compaction and stored_session_id rotation', async () => {
    await mountWith(
      [
        { id: 'row-1-user', rowId: 1, sessionId: 'stored-row-id', role: 'user', parts: [textPart('old turn 1')] },
        {
          id: 'row-2-assistant',
          rowId: 2,
          sessionId: 'stored-row-id',
          role: 'assistant',
          parts: [textPart('old ans 1')]
        },
        { id: 'user-turn-4', role: 'user', parts: [textPart('turn 4 triggering compaction')] }
      ],
      { busy: true, sawAssistantPayload: true }
    )

    // Mid-turn compaction + stored_session_id rotation
    act(() => {
      handleEvent!({ payload: { kind: 'compacting' }, session_id: SID, type: 'status.update' })
      handleEvent!({ payload: { kind: 'compacted' }, session_id: SID, type: 'status.update' })
      handleEvent!({ payload: { stored_session_id: 'child-tip-2' }, session_id: SID, type: 'session.info' })
    })

    // Ancestor rows with previous sessionId are marked non-rewindable immediately
    expect(messages().find(m => m.id === 'row-1-user')?.rewindable).toBe(false)
    expect(messages().find(m => m.id === 'row-2-assistant')?.rewindable).toBe(false)
    expect(sessionStates.get(SID)?.storedSessionId).toBe('child-tip-2')

    // On turn settle, hydrateFromStoredSession MUST run with the rotated tip id even though sawAssistantPayload=true
    act(() => {
      handleEvent!({
        payload: { text: 'ans 4', user_row_id: 40 },
        session_id: SID,
        type: 'message.complete'
      })
    })

    expect(hydrateMock).toHaveBeenCalledWith(3, 'child-tip-2', SID)
    expect(messages().find(m => m.id === 'user-turn-4')?.rowId).toBe(40)
  })
})
