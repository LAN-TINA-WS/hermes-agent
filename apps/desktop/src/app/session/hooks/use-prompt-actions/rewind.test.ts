import { describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { type ChatMessage, textPart } from '@/lib/chat-messages'

import {
  applyReloadOptimistic,
  applyRewindOptimistic,
  canFallbackToPlainResend,
  isStaleTargetError,
  planEdit,
  planReload,
  planRestore,
  runRewindSubmit,
  truncateSubmitParams
} from './rewind'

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

  it('P0-1: clears dead rowId on kept/edited user turn and reload user turn so 2nd rewind never sends soft-deleted rowId', () => {
    const base = {
      awaitingResponse: false,
      busy: false,
      interimBoundaryPending: false,
      interrupted: false,
      messages: [
        { id: 'row-10-user', rowId: 10, role: 'user', parts: [textPart('first prompt')] },
        { id: 'row-11-assistant', rowId: 11, role: 'assistant', parts: [textPart('first reply')] },
        { id: 'row-12-user', rowId: 12, role: 'user', parts: [textPart('second prompt')] }
      ],
      pendingBranchGroup: null,
      sawAssistantPayload: true,
      streamId: null,
      turnConfirmedByServer: false,
      turnStartedAt: null
    } as unknown as ClientSessionState

    // 1st restore sends rowId=10, optimistic state clears rowId on kept turn
    const firstPlan = planRestore(base.messages, 'row-10-user')
    expect(firstPlan.rowId).toBe(10)

    const afterFirstRestore = applyRewindOptimistic(base, firstPlan.sourceIndex, undefined, false)
    expect(afterFirstRestore.messages[0].rowId).toBeUndefined()

    // 2nd restore before hydration/new user_row_id must NOT send dead rowId=10
    const secondPlan = planRestore(afterFirstRestore.messages, 'row-10-user')
    expect(secondPlan.rowId).toBeUndefined()
    expect(
      truncateSubmitParams(secondPlan.truncateOrdinal, {
        expectedText: secondPlan.expectedText,
        rowId: secondPlan.rowId
      })
    ).toEqual({
      truncate_before_user_ordinal: 0,
      confirm_empty_truncate: true,
      truncate_expected_text: 'first prompt'
    })

    // planEdit + applyRewindOptimistic also clear dead rowId and stale attachmentRefs
    const editMessages: ChatMessage[] = [
      {
        id: 'row-20-user',
        rowId: 20,
        role: 'user',
        parts: [textPart('old caption')],
        attachmentRefs: ['@image:/tmp/old.png', 'data:image/png;base64,AAAA'],
        replayRefs: ['@image:/tmp/old.png'],
        submittedText: 'old caption'
      },
      { id: 'row-21-assistant', rowId: 21, role: 'assistant', parts: [textPart('old reply')] }
    ]
    const editPlan = planEdit(editMessages, {
      role: 'user',
      sourceId: 'row-20-user',
      parentId: null,
      content: [{ type: 'text', text: 'edited prompt only' }]
    } as never)

    expect(editPlan).not.toBeNull()
    expect(editPlan!.rowId).toBe(20)
    expect(editPlan!.editedMessage.rowId).toBeUndefined()
    expect(editPlan!.editedMessage.attachmentRefs).toBeUndefined()
    expect(editPlan!.editedMessage.replayRefs).toBeUndefined()
    expect(editPlan!.editedMessage.submittedText).toBeUndefined()

    // applyReloadOptimistic clears dead rowId on user turn too
    const reloadPlan = planReload(base.messages, 'row-11-assistant')
    expect(reloadPlan?.rowId).toBe(10)
    const afterReload = applyReloadOptimistic(base, reloadPlan!)
    expect(afterReload.messages[0].rowId).toBeUndefined()
  })
})

describe('rewind P0-2 / P0-3 / P0-4 / P1-6 / P1-7 / P1-8 regressions', () => {
  it('P0-2 & P1-7: excludes ancestor/compacted rows from active-tip ordinal and sets confirm_empty_truncate=true on first active tip turn', () => {
    const messages: ChatMessage[] = [
      {
        id: 'row-1-user',
        rowId: 1,
        role: 'user',
        sessionId: 'ancestor-1',
        compacted: true,
        rewindable: false,
        parts: [textPart('old turn 1')]
      },
      {
        id: 'row-2-assistant',
        rowId: 2,
        role: 'assistant',
        sessionId: 'ancestor-1',
        compacted: true,
        rewindable: false,
        parts: [textPart('old reply 1')]
      },
      {
        id: 'row-3-user',
        rowId: 3,
        role: 'user',
        sessionId: 'ancestor-1',
        rewindable: false,
        parts: [textPart('old turn 2')]
      },
      {
        id: 'row-4-assistant',
        rowId: 4,
        role: 'assistant',
        sessionId: 'ancestor-1',
        rewindable: false,
        parts: [textPart('old reply 2')]
      },
      { id: 'row-10-user', rowId: 10, role: 'user', sessionId: 'tip-1', parts: [textPart('active tip first')] },
      { id: 'row-11-assistant', rowId: 11, role: 'assistant', sessionId: 'tip-1', parts: [textPart('active reply')] },
      { id: 'user-live-2', role: 'user', parts: [textPart('active tip second')] }
    ]

    // Ancestor/compacted rows fail closed in planRestore, planEdit, planReload
    expect(() => planRestore(messages, 'row-1-user')).toThrow(/compacted or archived/i)
    expect(
      planEdit(messages, {
        role: 'user',
        sourceId: 'row-1-user',
        parentId: null,
        content: [{ type: 'text', text: 'cannot edit ancestor' }]
      } as never)
    ).toBeNull()
    expect(planReload(messages, 'row-2-assistant')).toBeNull()

    // First active-tip turn gets ordinal 0 -> confirm_empty_truncate: true!
    const tipFirst = planRestore(messages, 'row-10-user')
    expect(tipFirst.truncateOrdinal).toBe(0)
    expect(tipFirst.rowId).toBe(10)
    expect(
      truncateSubmitParams(tipFirst.truncateOrdinal, { expectedText: tipFirst.expectedText, rowId: tipFirst.rowId })
    ).toEqual({
      truncate_before_user_ordinal: 0,
      confirm_empty_truncate: true,
      truncate_before_row_id: 10,
      truncate_expected_text: 'active tip first'
    })

    // Second active-tip turn gets ordinal 1 (NOT 3!)
    const tipSecond = planRestore(messages, 'user-live-2')
    expect(tipSecond.truncateOrdinal).toBe(1)
  })

  it('P0-3: never leaks data:image base64 into plan.text or plan.expectedText for live image-only/image+caption turns and preserves un-hoisted expectedText for attached context', () => {
    const dataUrl = `data:image/png;base64,${'A'.repeat(120)}`
    const messages: ChatMessage[] = [
      {
        id: 'user-img-only',
        role: 'user',
        parts: [textPart('')],
        attachmentRefs: [dataUrl],
        replayRefs: ['@image:/workspace/cat.png'],
        submittedText: 'Describe this image.'
      },
      {
        id: 'user-img-caption-no-replay',
        role: 'user',
        parts: [textPart('what is in this screenshot?')],
        attachmentRefs: [dataUrl]
      },
      {
        id: 'user-img-only-unsynced',
        role: 'user',
        parts: [textPart('')],
        attachmentRefs: [dataUrl]
      },
      {
        id: 'row-30-user',
        rowId: 30,
        role: 'user',
        parts: [textPart('@file:src/main.ts\n\nexplain this file')],
        rewindExpectedText: 'explain this file'
      }
    ]

    const imgOnly = planRestore(messages, 'user-img-only')
    expect(imgOnly.text).toBe('Describe this image.\n@image:/workspace/cat.png')
    expect(imgOnly.expectedText).toBe('Describe this image.')
    expect(imgOnly.text).not.toContain('data:image/')
    expect(imgOnly.expectedText).not.toContain('data:image/')

    const imgCaption = planRestore(messages, 'user-img-caption-no-replay')
    expect(imgCaption.text).toBe('what is in this screenshot?')
    expect(imgCaption.expectedText).toBe('what is in this screenshot?')
    expect(imgCaption.text).not.toContain('data:image/')

    // Defensive: raw data:image without submittedText/replayRefs refuses instead of sending base64
    expect(() => planRestore(messages, 'user-img-only-unsynced')).toThrow()

    // Persisted attached-context turn replays @file: ref while expectedText uses un-hoisted prose
    const attached = planRestore(messages, 'row-30-user')
    expect(attached.text).toBe('@file:src/main.ts\n\nexplain this file')
    expect(attached.expectedText).toBe('explain this file')
  })

  it('P1-6: planRestore fails closed on stale id when window-relative ordinal disagrees and text is duplicated', () => {
    const messages: ChatMessage[] = []

    for (let i = 0; i < 12; i += 1) {
      messages.push(
        { id: `u${i}`, rowId: 100 + i * 2, role: 'user', parts: [textPart(i === 2 || i === 10 ? '继续' : `msg ${i}`)] },
        { id: `a${i}`, rowId: 101 + i * 2, role: 'assistant', parts: [textPart(`ans ${i}`)] }
      )
    }

    // Clicked stale id for u10 ("继续") with window-relative ordinal 1 (which in full array is u1 "msg 1").
    // Since "继续" is ambiguous (u2 and u10), planRestore MUST fail closed instead of slicing u1!
    expect(() => planRestore(messages, 'stale-user-id', { text: '继续', userOrdinal: 1 })).toThrow(
      /could not find the message/i
    )

    // When the text is unique across full messages, fallback safely resolves that exact turn.
    const uniquePlan = planRestore(messages, 'stale-user-id', { text: 'msg 11', userOrdinal: 1 })
    expect(uniquePlan.sourceIndex).toBe(22)
    expect(uniquePlan.truncateOrdinal).toBe(11)
  })

  it('P0-4 & P1-8: handles failed turns across intermediate system messages, excludes earlier unpersisted failed turns from ordinals, and resolves hydrated sourceId via parentId in planEdit', () => {
    const messages: ChatMessage[] = [
      { id: 'u-failed-old', role: 'user', parts: [textPart('failed earlier')] },
      { id: 'sys-mid', role: 'system', parts: [textPart('model changed')] },
      { id: 'a-err-old', role: 'assistant', parts: [], error: 'network down' },
      { id: 'row-50-user', rowId: 50, role: 'user', parts: [textPart('real first turn')] },
      { id: 'row-51-assistant', rowId: 51, role: 'assistant', parts: [textPart('real reply')] },
      { id: 'u-failed-tail', role: 'user', parts: [textPart('failed latest')] },
      { id: 'sys-tail', role: 'system', parts: [textPart('interrupted')] },
      { id: 'a-err-tail', role: 'assistant', parts: [], error: 'timeout' }
    ]

    // Earlier unpersisted failed turn does NOT shift ordinal of row-50-user (ordinal 0)
    const realFirst = planRestore(messages, 'row-50-user')
    expect(realFirst.truncateOrdinal).toBe(0)

    // Earlier non-trailing unpersisted failed turn cannot be rewound
    expect(() => planRestore(messages, 'u-failed-old')).toThrow(/could not find/i)

    // Trailing unpersisted failed turn (even with intermediate system notice) sets isFailedTurn=true for plain resend
    const tailRestore = planRestore(messages, 'u-failed-tail')
    expect(tailRestore.isFailedTurn).toBe(true)
    expect(tailRestore.truncateOrdinal).toBeUndefined()
    expect(tailRestore.rowId).toBeUndefined()

    const tailEdit = planEdit(messages, {
      role: 'user',
      sourceId: 'u-failed-tail',
      parentId: 'row-51-assistant',
      content: [{ type: 'text', text: 'retry edited' }]
    } as never)
    expect(tailEdit?.isFailedTurn).toBe(true)
    expect(tailEdit?.truncateOrdinal).toBeUndefined()

    // Hydration rotated user-* -> row-60-user while edit composer was open; parentId resolves it cleanly
    const hydrated: ChatMessage[] = [
      { id: 'row-50-user', rowId: 50, role: 'user', parts: [textPart('turn 1')] },
      { id: 'row-51-assistant', rowId: 51, role: 'assistant', parts: [textPart('reply 1')] },
      { id: 'row-60-user', rowId: 60, role: 'user', parts: [textPart('turn 2')] }
    ]
    const rotatedEdit = planEdit(hydrated, {
      role: 'user',
      sourceId: 'user-optimistic-stale',
      parentId: 'row-51-assistant',
      content: [{ type: 'text', text: 'turn 2 edited' }]
    } as never)
    expect(rotatedEdit?.sourceIndex).toBe(2)
    expect(rotatedEdit?.rowId).toBe(60)
    expect(rotatedEdit?.truncateOrdinal).toBe(1)

    // Helpers for stale target & plain resend gating
    expect(isStaleTargetError(new Error('target user message is no longer in session history'))).toBe(true)
    expect(
      canFallbackToPlainResend(
        [
          { id: 'u1', role: 'user', parts: [textPart('hi')] },
          { id: 's1', role: 'system', parts: [textPart('notice')] }
        ],
        { isFailedTurn: false, rowId: undefined, sourceIndex: 0 }
      )
    ).toBe(true)
    expect(
      canFallbackToPlainResend(
        [
          { id: 'u1', rowId: 10, role: 'user', parts: [textPart('hi')] },
          { id: 'a1', role: 'assistant', parts: [textPart('reply')] }
        ],
        { isFailedTurn: false, rowId: 10, sourceIndex: 0 }
      )
    ).toBe(false)
  })

  it('excludes PROCESS_NOTIFICATION_RE and user-redirect-queued-* from countable ordinals and gates them off rewind/edit/reload', () => {
    const messages: ChatMessage[] = [
      {
        id: 'row-1-user',
        rowId: 1,
        role: 'user',
        parts: [textPart('[IMPORTANT: Background process proc_1 completed normally (exit code 0)]')]
      },
      { id: 'row-2-assistant', rowId: 2, role: 'assistant', parts: [textPart('handled process')] },
      { id: 'row-3-user', rowId: 3, role: 'user', parts: [textPart('real first human prompt')] },
      { id: 'row-4-assistant', rowId: 4, role: 'assistant', parts: [textPart('real reply')] },
      {
        id: 'user-redirect-queued-99',
        role: 'user',
        rewindable: false,
        parts: [textPart('queued steer')]
      }
    ]

    // Process notification does NOT shift real human prompt's ordinal (ordinal 0 -> confirm_empty_truncate: true)
    const realFirst = planRestore(messages, 'row-3-user')
    expect(realFirst.truncateOrdinal).toBe(0)

    // Process notification and queued redirect bubbles cannot be restored, edited, or reloaded
    expect(() => planRestore(messages, 'row-1-user')).toThrow(/could not find/i)
    expect(() => planRestore(messages, 'user-redirect-queued-99')).toThrow(/could not find/i)
    expect(
      planEdit(messages, {
        role: 'user',
        sourceId: 'row-1-user',
        parentId: null,
        content: [{ type: 'text', text: 'cannot edit process note' }]
      } as never)
    ).toBeNull()
    expect(planReload(messages, 'row-2-assistant')).toBeNull()
  })
})
