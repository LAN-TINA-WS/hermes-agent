import { act, cleanup, render, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { useEffect, useMemo } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerScope } from '@/app/chat/composer/scope'
import { type ChatMessage, textPart } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import { createComposerAttachmentScope } from '@/store/composer'
import { clearNotifications } from '@/store/notifications'
import { clearAllPendingSessionModels } from '@/store/pending-session-model'
import { $sessions } from '@/store/session'
import {
  $sessionStates,
  $sessionTileDelegate,
  clearAllSessionStates,
  dropSessionState,
  publishSessionState,
  setSessionTileDelegate
} from '@/store/session-states'

import { _submitInFlight } from '../session/hooks/use-prompt-actions/utils'

import { useSessionTileActions } from './session-tile-actions'

const mockRequestGateway = vi.fn()

vi.mock('@/app/gateway/hooks/use-gateway-request', () => ({
  useGatewayRequest: () => ({ requestGateway: mockRequestGateway })
}))

vi.mock('@/hermes', () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  getSession: vi.fn(async () => null),
  PROMPT_SUBMIT_REQUEST_TIMEOUT_MS: 1_800_000,
  setApiRequestProfile: vi.fn()
}))

const STORED_ID = 'stored-tile-1'
const RUNTIME_ID = 'runtime-tile-1'
const RECOVERED_ID = 'runtime-tile-recovered'

type TileHandle = ReturnType<typeof useSessionTileActions>

function makeScope(): ComposerScope {
  return {
    $awaitingInput: atom(false),
    $messages: atom<ChatMessage[]>([]),
    attachments: createComposerAttachmentScope(),
    target: `tile:${STORED_ID}` as ComposerScope['target']
  }
}

function TileHarness({
  onReady,
  runtimeId = RUNTIME_ID,
  storedSessionId = STORED_ID
}: {
  onReady: (handle: TileHandle) => void
  runtimeId?: string
  storedSessionId?: string
}) {
  const scope = useMemo(() => makeScope(), [])
  const actions = useSessionTileActions({ runtimeId, scope, storedSessionId })

  useEffect(() => {
    onReady(actions)
  }, [actions, onReady])

  return null
}

function seedTileState(messages: ChatMessage[], runtimeId = RUNTIME_ID, busy = false) {
  publishSessionState(runtimeId, {
    ...createClientSessionState(STORED_ID, messages),
    busy
  })
}

describe('useSessionTileActions rewind parity', () => {
  const evicted: string[] = []

  beforeEach(() => {
    mockRequestGateway.mockReset()
    evicted.length = 0
    _submitInFlight.clear()
    clearNotifications()
    clearAllPendingSessionModels()
    clearAllSessionStates()
    $sessions.set([])

    setSessionTileDelegate({
      archiveSession: vi.fn(async () => undefined),
      branchSession: vi.fn(async () => undefined),
      deleteSession: vi.fn(async () => undefined),
      discardQueuedDeltas: vi.fn(),
      evictRuntime: vi.fn((id: string) => {
        evicted.push(id)
        dropSessionState(id)
      }),
      executeSlash: vi.fn(async () => undefined),
      interruptSession: vi.fn(async () => undefined),
      resumeTile: vi.fn(async () => RUNTIME_ID),
      submitToSession: vi.fn(async () => undefined),
      updateSession: (id, updater) => {
        const current = $sessionStates.get()[id] ?? createClientSessionState(STORED_ID)
        const next = updater(current)
        publishSessionState(id, next)

        return next
      }
    })
  })

  afterEach(() => {
    cleanup()
    _submitInFlight.clear()
    clearAllPendingSessionModels()
    clearAllSessionStates()
    $sessionTileDelegate.set(null)
    vi.restoreAllMocks()
  })

  async function mountTile(): Promise<TileHandle> {
    let handle: TileHandle | null = null
    render(<TileHarness onReady={h => (handle = h)} />)
    await waitFor(() => expect(handle).not.toBeNull())

    return handle!
  }

  it('uses canonicalSubmitLockKey(storedId, runtimeId) across restore, edit, and reload', async () => {
    seedTileState([
      { id: 'row-1-user', rowId: 1, role: 'user', parts: [textPart('hello')] },
      { id: 'row-2-assistant', rowId: 2, role: 'assistant', parts: [textPart('world')] }
    ])

    const handle = await mountTile()

    // Holding the canonical stored-session lock (used by submit.ts) blocks tile rewinds too
    _submitInFlight.add(STORED_ID)

    await act(async () => {
      await handle.restoreToMessage('row-1-user')
      await handle.editMessage({
        role: 'user',
        sourceId: 'row-1-user',
        parentId: null,
        content: [{ type: 'text', text: 'edited' }]
      } as never)
      await handle.reloadFromMessage('row-2-assistant')
    })

    expect(mockRequestGateway).not.toHaveBeenCalled()
    _submitInFlight.delete(STORED_ID)
  })

  it('clears dead rowId on 1st tile restore so a 2nd restore never resends the soft-deleted rowId', async () => {
    mockRequestGateway.mockResolvedValue({ status: 'streaming' })
    seedTileState([
      { id: 'row-10-user', rowId: 10, role: 'user', parts: [textPart('first')] },
      { id: 'row-11-assistant', rowId: 11, role: 'assistant', parts: [textPart('reply')] }
    ])

    const handle = await mountTile()

    await act(async () => {
      await handle.restoreToMessage('row-10-user')
    })

    expect(mockRequestGateway).toHaveBeenLastCalledWith(
      'prompt.submit',
      {
        session_id: RUNTIME_ID,
        text: 'first',
        truncate_before_user_ordinal: 0,
        confirm_empty_truncate: true,
        truncate_before_row_id: 10,
        truncate_expected_text: 'first'
      },
      1_800_000
    )

    // Kept optimistic user turn has rowId cleared
    expect($sessionStates.get()[RUNTIME_ID]?.messages[0]?.rowId).toBeUndefined()

    // 2nd restore while idle omits dead truncate_before_row_id=10
    publishSessionState(RUNTIME_ID, { ...$sessionStates.get()[RUNTIME_ID]!, busy: false })
    mockRequestGateway.mockClear()

    await act(async () => {
      await handle.restoreToMessage('row-10-user')
    })

    expect(mockRequestGateway).toHaveBeenLastCalledWith(
      'prompt.submit',
      {
        session_id: RUNTIME_ID,
        text: 'first',
        truncate_before_user_ordinal: 0,
        confirm_empty_truncate: true,
        truncate_expected_text: 'first'
      },
      1_800_000
    )
  })

  it('falls back to plain resend on tile restoreToMessage and editMessage when trailing unpersisted turn hits stale target error', async () => {
    let calls = 0
    mockRequestGateway.mockImplementation(async (method: string) => {
      if (method === 'prompt.submit') {
        calls += 1

        if (calls === 1) {
          throw new Error('target user message is no longer in session history')
        }
      }

      return { status: 'streaming' }
    })

    seedTileState([{ id: 'user-live-1', role: 'user', parts: [textPart('trailing live prompt')] }])
    const handle = await mountTile()

    await act(async () => {
      await handle.restoreToMessage('user-live-1')
    })

    expect(calls).toBe(2)
    expect(mockRequestGateway).toHaveBeenNthCalledWith(
      2,
      'prompt.submit',
      { session_id: RUNTIME_ID, text: 'trailing live prompt' },
      1_800_000
    )

    // Same parity for editMessage
    calls = 0
    mockRequestGateway.mockClear()
    seedTileState([{ id: 'user-live-2', role: 'user', parts: [textPart('edit me')] }])

    await act(async () => {
      await handle.editMessage({
        role: 'user',
        sourceId: 'user-live-2',
        parentId: null,
        content: [{ type: 'text', text: 'edited prompt' }]
      } as never)
    })

    expect(calls).toBe(2)
    expect(mockRequestGateway).toHaveBeenNthCalledWith(
      2,
      'prompt.submit',
      { session_id: RUNTIME_ID, text: 'edited prompt' },
      1_800_000
    )
  })

  it('auto-resumes stale runtime on session-not-found during tile restoreToMessage and retries on recovered id', async () => {
    let submits = 0
    mockRequestGateway.mockImplementation(async (method: string) => {
      if (method === 'prompt.submit') {
        submits += 1

        if (submits === 1) {
          throw new Error('session not found')
        }

        return { status: 'streaming' }
      }

      if (method === 'session.resume') {
        return { session_id: RECOVERED_ID }
      }

      return {}
    })

    seedTileState([
      { id: 'row-30-user', rowId: 30, role: 'user', parts: [textPart('recover me')] },
      { id: 'row-31-assistant', rowId: 31, role: 'assistant', parts: [textPart('old reply')] }
    ])

    const handle = await mountTile()

    await act(async () => {
      await handle.restoreToMessage('row-30-user')
    })

    expect(mockRequestGateway).toHaveBeenCalledWith('session.resume', {
      session_id: STORED_ID,
      source: 'desktop',
      omit_messages: true
    })
    expect(mockRequestGateway).toHaveBeenLastCalledWith(
      'prompt.submit',
      {
        session_id: RECOVERED_ID,
        text: 'recover me',
        truncate_before_user_ordinal: 0,
        confirm_empty_truncate: true,
        truncate_before_row_id: 30,
        truncate_expected_text: 'recover me'
      },
      1_800_000
    )
    expect(evicted).toContain(RUNTIME_ID)
  })

  it('preserves picked model/provider across tile stale-runtime session.resume recovery and replays config.set when resumed.info disagrees', async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = []
    let submits = 0
    mockRequestGateway.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })

      if (method === 'prompt.submit') {
        submits += 1

        if (submits === 1) {
          throw new Error('session not found')
        }

        return { status: 'streaming' }
      }

      if (method === 'session.resume') {
        return { info: { model: 'step-5', provider: 'stepfun' }, session_id: RECOVERED_ID }
      }

      return {}
    })

    publishSessionState(RUNTIME_ID, {
      ...createClientSessionState(STORED_ID, [
        { id: 'row-40-user', rowId: 40, role: 'user', parts: [textPart('recover tile model')] },
        { id: 'row-41-assistant', rowId: 41, role: 'assistant', parts: [textPart('old reply')] }
      ]),
      model: 'grok-4.7',
      provider: 'yeta'
    })

    const handle = await mountTile()

    await act(async () => {
      await handle.restoreToMessage('row-40-user')
    })

    expect(calls.map(c => c.method)).toEqual(['prompt.submit', 'session.resume', 'config.set', 'prompt.submit'])
    expect(calls[1]?.params).toEqual({
      session_id: STORED_ID,
      source: 'desktop',
      omit_messages: true,
      model: 'grok-4.7',
      provider: 'yeta'
    })
    expect(calls[2]?.params).toEqual({
      session_id: RECOVERED_ID,
      key: 'model',
      value: 'grok-4.7 --provider yeta --session'
    })
    expect($sessionStates.get()[RECOVERED_ID]).toMatchObject({
      model: 'grok-4.7',
      provider: 'yeta'
    })
  })
})
