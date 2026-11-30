import { describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { type ChatMessage, textPart } from '@/lib/chat-messages'

import { applyRewindOptimistic, planRestore, runRewindSubmit, truncateSubmitParams } from './rewind'

describe('truncateSubmitParams', () => {
  it('omits truncation fields when no ordinal or rowId is set', () => {
    expect(truncateSubmitParams(undefined)).toEqual({})
  })

  it('requires confirm_empty_truncate only for ordinal 0', () => {
    expect(truncateSubmitParams(0)).toEqual({
      truncate_before_user_ordinal: 0,
      confirm_empty_truncate: true
    })
    expect(truncateSubmitParams(1)).toEqual({
      truncate_before_user_ordinal: 1
    })
  })

  it('attaches rowId and expectedText anchors when provided', () => {
    expect(truncateSubmitParams(2, { expectedText: 'fix bug', rowId: 42 })).toEqual({
      truncate_before_user_ordinal: 2,
      truncate_before_row_id: 42,
      truncate_expected_text: 'fix bug'
    })
  })
})

describe('planRestore', () => {
  it('ignores window-relative userOrdinal when messageId resolves in full $messages', () => {
    const messages: ChatMessage[] = []

    for (let i = 0; i < 25; i++) {
      messages.push(
        { id: `u${i}`, role: 'user', rowId: 100 + i * 2, parts: [textPart(`prompt ${i}`)] },
        { id: `a${i}`, role: 'assistant', rowId: 101 + i * 2, parts: [textPart(`reply ${i}`)] }
      )
    }

    // Windowed thread rendered U20..U24, so clicking U23 passes window-local ordinal 3.
    // Must compute full ordinal 23 (never 3!) and carry durable rowId + expectedText.
    const plan = planRestore(messages, 'u23', { text: 'prompt 23', userOrdinal: 3 })

    expect(plan.sourceIndex).toBe(46)
    expect(plan.truncateOrdinal).toBe(23)
    expect(plan.rowId).toBe(146)
    expect(plan.expectedText).toBe('prompt 23')
    expect(plan.text).toBe('prompt 23')
  })

  it('preserves image attachmentRefs when restoring a prompt (including image-only)', () => {
    const messages: ChatMessage[] = [
      {
        id: 'u0',
        role: 'user',
        rowId: 10,
        parts: [textPart('describe this')],
        attachmentRefs: ['@image:C:/tmp/cat.png']
      },
      {
        id: 'u1',
        role: 'user',
        rowId: 12,
        parts: [],
        attachmentRefs: ['@image:C:/tmp/only.png']
      }
    ]

    const withCaption = planRestore(messages, 'u0')
    expect(withCaption.text).toBe('describe this\n@image:C:/tmp/cat.png')
    expect(withCaption.expectedText).toBe('describe this')

    const imageOnly = planRestore(messages, 'u1')
    expect(imageOnly.text).toBe('@image:C:/tmp/only.png')
    expect(imageOnly.rowId).toBe(12)
  })
})

describe('runRewindSubmit', () => {
  it('retries instead of accepting queued/redirected status on a truncating submit', async () => {
    let attempts = 0

    const requestGateway = vi.fn(async (method: string) => {
      if (method === 'prompt.submit') {
        attempts += 1

        if (attempts === 1) {
          return { status: 'redirected' }
        }

        return { status: 'streaming' }
      }

      return { status: 'interrupted' }
    })

    await runRewindSubmit(requestGateway as never, 'sid-1', 'retry prompt', 1, true, {
      expectedText: 'retry prompt',
      rowId: 55
    })

    expect(attempts).toBe(2)
    expect(requestGateway).toHaveBeenCalledWith(
      'prompt.submit',
      {
        session_id: 'sid-1',
        text: 'retry prompt',
        truncate_before_user_ordinal: 1,
        truncate_before_row_id: 55,
        truncate_expected_text: 'retry prompt'
      },
      1_800_000
    )
  })
})

describe('applyRewindOptimistic', () => {
  it('holds interrupted=true when rewinding a busy turn and clears stale stream state', () => {
    const base = {
      awaitingResponse: false,
      busy: true,
      interimBoundaryPending: true,
      interrupted: false,
      messages: [
        { id: 'u0', role: 'user', parts: [textPart('hi')] },
        { id: 'a0', role: 'assistant', parts: [textPart('old reply')] }
      ],
      pendingBranchGroup: 'bg-1',
      sawAssistantPayload: true,
      streamId: 'stream-old',
      turnConfirmedByServer: true,
      turnStartedAt: 100
    } as unknown as ClientSessionState

    const next = applyRewindOptimistic(base, 0, undefined, true)
    expect(next.interrupted).toBe(true)
    expect(next.streamId).toBeNull()
    expect(next.interimBoundaryPending).toBe(false)
    expect(next.messages.map(m => m.id)).toEqual(['u0'])
  })
})
