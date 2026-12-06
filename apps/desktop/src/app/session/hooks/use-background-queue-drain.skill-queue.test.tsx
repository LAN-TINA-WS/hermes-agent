import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { QueueEditState } from '@/app/chat/composer/composer-utils'
import { useComposerQueue } from '@/app/chat/composer/hooks/use-composer-queue'
import type { ChatBarProps } from '@/app/chat/composer/types'
import type { ComposerAttachment } from '@/store/composer'
import {
  $parkedQueueSessions,
  $queuedPromptsBySession,
  enqueueQueuedPrompt,
  getQueuedPrompts,
  queuedAttachmentsEqual,
  updateQueuedPrompt
} from '@/store/composer-queue'
import { $sessions } from '@/store/session'
import { clearAllSessionStates } from '@/store/session-states'

import { useBackgroundQueueDrain } from './use-background-queue-drain'
import type { SubmitTextOptions } from './use-prompt-actions/utils'

const EXPANDED_SKILL_BODY =
  '[IMPORTANT: The user has invoked the "work" skill]\n\nFollow the work checklist carefully for: fix leak'
const SKILL_DISPLAY = '/work fix leak'

function attachment(id: string, kind: ComposerAttachment['kind'] = 'file'): ComposerAttachment {
  return {
    id,
    kind,
    label: id,
    refText: `@file:${id}`
  }
}

function BackgroundHarness({
  runtimeMap,
  selectedStoredSessionId = 'stored-session-b',
  submitText
}: {
  runtimeMap: MutableRefObject<Map<string, string>>
  selectedStoredSessionId?: string | null
  submitText: (text: string, options?: SubmitTextOptions) => Promise<boolean> | boolean
}) {
  useBackgroundQueueDrain({
    enabled: true,
    runtimeIdByStoredSessionIdRef: runtimeMap,
    selectedStoredSessionId,
    submitText
  })

  return null
}

describe('DESK-03: queued /skill displayText preservation & background drain', () => {
  beforeEach(() => {
    window.localStorage.clear()
    $queuedPromptsBySession.set({})
    $parkedQueueSessions.set({})
    $sessions.set([])
    clearAllSessionStates()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    window.localStorage.clear()
    $queuedPromptsBySession.set({})
    $parkedQueueSessions.set({})
    $sessions.set([])
    clearAllSessionStates()
  })

  it('forwards displayText when draining a queued /skill entry in the background', async () => {
    const runtimeMap = { current: new Map([['stored-session-a', 'rt-session-a']]) }
    const submitText = vi.fn(async () => true)
    const files = [attachment('notes.md')]

    enqueueQueuedPrompt('stored-session-a', {
      attachments: files,
      displayText: SKILL_DISPLAY,
      text: EXPANDED_SKILL_BODY
    })

    render(<BackgroundHarness runtimeMap={runtimeMap} submitText={submitText} />)

    await waitFor(() => {
      expect(submitText).toHaveBeenCalledWith(EXPANDED_SKILL_BODY, {
        attachments: files,
        displayText: SKILL_DISPLAY,
        fromQueue: true,
        sessionId: 'rt-session-a',
        storedSessionId: 'stored-session-a'
      })
    })
    await waitFor(() => expect(getQueuedPrompts('stored-session-a')).toHaveLength(0))
  })

  it('omits displayText when background-draining a plain prompt without displayText', async () => {
    const runtimeMap = { current: new Map([['stored-session-a', 'rt-session-a']]) }
    const submitText = vi.fn<(_text: string, _options?: SubmitTextOptions) => Promise<boolean>>(async () => true)

    enqueueQueuedPrompt('stored-session-a', {
      attachments: [],
      text: 'plain queued prompt'
    })

    render(<BackgroundHarness runtimeMap={runtimeMap} submitText={submitText} />)

    await waitFor(() => expect(submitText).toHaveBeenCalledTimes(1))
    const options = submitText.mock.calls[0]?.[1]
    expect(options?.displayText).toBeUndefined()
  })

  it('preserves expanded skill body and displayText in updateQueuedPrompt when visible text is unchanged', () => {
    const sid = 'stored-skill-store'
    const file1 = attachment('spec.md')
    const file2 = attachment('patch.diff')
    const entry = enqueueQueuedPrompt(sid, {
      attachments: [file1],
      displayText: SKILL_DISPLAY,
      text: EXPANDED_SKILL_BODY
    })!

    // No-op text save (matching visible displayText) must not overwrite expanded body
    expect(updateQueuedPrompt(sid, entry.id, { text: SKILL_DISPLAY })).toBe(false)
    expect(getQueuedPrompts(sid)[0]?.text).toBe(EXPANDED_SKILL_BODY)
    expect(getQueuedPrompts(sid)[0]?.displayText).toBe(SKILL_DISPLAY)

    // Saving with identical visible text + attachments must preserve expanded body & displayText
    updateQueuedPrompt(sid, entry.id, { attachments: [file1], text: SKILL_DISPLAY })
    expect(getQueuedPrompts(sid)[0]?.text).toBe(EXPANDED_SKILL_BODY)
    expect(getQueuedPrompts(sid)[0]?.displayText).toBe(SKILL_DISPLAY)

    // Updating attachments alone while visible text is unchanged preserves skill expansion
    expect(updateQueuedPrompt(sid, entry.id, { attachments: [file1, file2], text: SKILL_DISPLAY })).toBe(true)
    expect(getQueuedPrompts(sid)[0]?.text).toBe(EXPANDED_SKILL_BODY)
    expect(getQueuedPrompts(sid)[0]?.displayText).toBe(SKILL_DISPLAY)
    expect(getQueuedPrompts(sid)[0]?.attachments).toEqual([file1, file2])

    // Actually rewriting the visible text updates text and drops stale displayText
    expect(updateQueuedPrompt(sid, entry.id, { attachments: [file1, file2], text: 'custom manual prompt' })).toBe(true)
    expect(getQueuedPrompts(sid)[0]?.text).toBe('custom manual prompt')
    expect(getQueuedPrompts(sid)[0]?.displayText).toBeUndefined()
  })

  it('keeps /skill expansion intact across beginQueuedEdit, stepQueuedEdit, and unchanged exitQueuedEdit save', () => {
    const sid = 'stored-skill-hook'
    const file1 = attachment('log.txt')
    const first = enqueueQueuedPrompt(sid, {
      attachments: [file1],
      displayText: SKILL_DISPLAY,
      text: EXPANDED_SKILL_BODY
    })!
    const second = enqueueQueuedPrompt(sid, {
      attachments: [],
      displayText: '/review pr-42',
      text: '[IMPORTANT: The user has invoked the "review" skill]\n\nReview pr-42'
    })!

    const draftRef = { current: '' }
    let currentAttachments: ComposerAttachment[] = []
    const loadIntoComposer = vi.fn((text: string, nextAttachments: ComposerAttachment[]) => {
      draftRef.current = text
      currentAttachments = nextAttachments
    })
    const queueEditRef: { current: QueueEditState | null } = { current: null }
    const onSubmit = vi.fn<ChatBarProps['onSubmit']>(async () => true)

    const { hook } = (() => {
      const h = renderHook(
        ({ attachments }: { attachments: ComposerAttachment[] }) =>
          useComposerQueue({
            activeQueueSessionKey: sid,
            attachments,
            busy: true,
            clearDraft: () => {
              draftRef.current = ''
            },
            draftRef,
            focusInput: () => undefined,
            loadIntoComposer,
            onCancel: () => undefined,
            onSubmit,
            queueEditRef,
            queueSessionKey: sid,
            sessionId: 'rt-skill-hook'
          }),
        { initialProps: { attachments: currentAttachments } }
      )
      return { hook: h }
    })()

    // Begin editing the first /skill queued entry -> loads displayText into composer
    act(() => {
      hook.result.current.beginQueuedEdit(first)
    })
    expect(draftRef.current).toBe(SKILL_DISPLAY)
    hook.rerender({ attachments: currentAttachments })

    // ArrowDown past first -> second without editing text
    act(() => {
      expect(hook.result.current.stepQueuedEdit(1)).toBe(true)
    })
    expect(getQueuedPrompts(sid)[0]?.text).toBe(EXPANDED_SKILL_BODY)
    expect(getQueuedPrompts(sid)[0]?.displayText).toBe(SKILL_DISPLAY)
    expect(draftRef.current).toBe('/review pr-42')
    hook.rerender({ attachments: currentAttachments })

    // Save second entry with no text change
    act(() => {
      expect(hook.result.current.exitQueuedEdit('save')).toBe(true)
    })
    const finalQueue = getQueuedPrompts(sid)
    expect(finalQueue.find(e => e.id === first.id)?.text).toBe(EXPANDED_SKILL_BODY)
    expect(finalQueue.find(e => e.id === first.id)?.displayText).toBe(SKILL_DISPLAY)
    expect(finalQueue.find(e => e.id === second.id)?.text).toBe(
      '[IMPORTANT: The user has invoked the "review" skill]\n\nReview pr-42'
    )
    expect(finalQueue.find(e => e.id === second.id)?.displayText).toBe('/review pr-42')

    // Now edit first entry and genuinely change the text -> updates text and clears displayText
    act(() => {
      hook.result.current.beginQueuedEdit(first)
    })
    draftRef.current = 'edited regular prompt'
    hook.rerender({ attachments: currentAttachments })
    act(() => {
      expect(hook.result.current.exitQueuedEdit('save')).toBe(true)
    })
    const afterEdit = getQueuedPrompts(sid).find(e => e.id === first.id)!
    expect(afterEdit.text).toBe('edited regular prompt')
    expect(afterEdit.displayText).toBeUndefined()
  })

  it('normalizes legacy cached entries missing attachments on load and handles undefined attachments safely', async () => {
    expect(() => queuedAttachmentsEqual(undefined, [])).not.toThrow()
    expect(() => queuedAttachmentsEqual(undefined, undefined)).not.toThrow()
    expect(queuedAttachmentsEqual(undefined, [])).toBe(true)
    expect(queuedAttachmentsEqual(undefined, undefined)).toBe(true)
    expect(queuedAttachmentsEqual([], undefined)).toBe(true)
    expect(queuedAttachmentsEqual(undefined, [attachment('doc.md')])).toBe(false)

    const sid = 'stored-legacy-cache'
    window.localStorage.setItem(
      'hermes.desktop.composerQueue.v1',
      JSON.stringify({
        [sid]: [
          {
            displayText: SKILL_DISPLAY,
            id: 'legacy-skill-1',
            queuedAt: 123456,
            text: EXPANDED_SKILL_BODY
          }
        ]
      })
    )

    vi.resetModules()
    const freshStore = await import('@/store/composer-queue')

    try {
      const loaded = freshStore.getQueuedPrompts(sid)
      expect(loaded).toHaveLength(1)
      expect(loaded[0]?.attachments).toEqual([])
      expect(loaded[0]?.displayText).toBe(SKILL_DISPLAY)

      // No-op save with empty attachments does not throw and keeps entry intact
      expect(() =>
        freshStore.updateQueuedPrompt(sid, 'legacy-skill-1', { attachments: [], text: SKILL_DISPLAY })
      ).not.toThrow()
      expect(freshStore.updateQueuedPrompt(sid, 'legacy-skill-1', { attachments: [], text: SKILL_DISPLAY })).toBe(false)

      // Adding an attachment preserves expanded skill body and displayText losslessly
      const added = attachment('context.md')
      expect(freshStore.updateQueuedPrompt(sid, 'legacy-skill-1', { attachments: [added], text: SKILL_DISPLAY })).toBe(
        true
      )
      const updated = freshStore.getQueuedPrompts(sid)[0]!
      expect(updated.text).toBe(EXPANDED_SKILL_BODY)
      expect(updated.displayText).toBe(SKILL_DISPLAY)
      expect(updated.attachments).toEqual([added])
    } finally {
      vi.resetModules()
    }
  })
})
