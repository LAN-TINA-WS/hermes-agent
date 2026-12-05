import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getUiState, patchUiState, resetUiState } from '../app/uiStore.js'
import {
  clearClipboardCopyFailure,
  CLIPBOARD_COPY_FAILED_NOTICE_KEY,
  CLIPBOARD_COPY_FAILED_NOTICE_TEXT,
  copySelectionToClipboard,
  decideRightClickAction,
  reportClipboardCopyFailure
} from '../components/textInput.js'

describe('decideRightClickAction', () => {
  it('returns paste when there is no selection', () => {
    expect(decideRightClickAction('hello world', null)).toEqual({ action: 'paste' })
  })

  it('returns paste for a collapsed (empty) range', () => {
    expect(decideRightClickAction('hello world', { end: 5, start: 5 })).toEqual({
      action: 'paste'
    })
  })

  it('copies the slice when range covers non-empty text', () => {
    expect(decideRightClickAction('hello world', { end: 5, start: 0 })).toEqual({
      action: 'copy',
      text: 'hello'
    })
  })

  it('copies a middle slice', () => {
    expect(decideRightClickAction('hello world', { end: 11, start: 6 })).toEqual({
      action: 'copy',
      text: 'world'
    })
  })

  it('falls back to paste when slice is empty (out-of-range indices)', () => {
    expect(decideRightClickAction('', { end: 5, start: 0 })).toEqual({ action: 'paste' })
  })

  it('handles unicode (emoji, CJK) in the slice', () => {
    const value = 'hi 你好 🎉'
    expect(decideRightClickAction(value, { end: 5, start: 3 })).toEqual({
      action: 'copy',
      text: '你好'
    })
  })

  it('preserves leading/trailing whitespace in the copied slice', () => {
    expect(decideRightClickAction('  spaced  ', { end: 10, start: 0 })).toEqual({
      action: 'copy',
      text: '  spaced  '
    })
  })
})

describe('copySelectionToClipboard failure feedback (H-07)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearClipboardCopyFailure()
    resetUiState()
  })

  afterEach(() => {
    clearClipboardCopyFailure()
    resetUiState()
    vi.useRealTimers()
  })

  it('surfaces an error notice when clipboard write returns false and clears after TTL', async () => {
    const writer = vi.fn().mockResolvedValue(false)

    await expect(copySelectionToClipboard('selected draft', writer)).resolves.toBe(false)
    expect(writer).toHaveBeenCalledWith('selected draft')
    expect(getUiState().notice).toMatchObject({
      key: CLIPBOARD_COPY_FAILED_NOTICE_KEY,
      kind: 'ttl',
      level: 'error',
      text: CLIPBOARD_COPY_FAILED_NOTICE_TEXT
    })

    vi.advanceTimersByTime(4000)
    expect(getUiState().notice).toBeNull()
  })

  it('surfaces an error notice when clipboard write rejects', async () => {
    const writer = vi.fn().mockRejectedValue(new Error('ENAMETOOLONG'))

    await expect(copySelectionToClipboard('selected draft', writer)).resolves.toBe(false)
    expect(getUiState().notice).toMatchObject({
      key: CLIPBOARD_COPY_FAILED_NOTICE_KEY,
      level: 'error',
      text: CLIPBOARD_COPY_FAILED_NOTICE_TEXT
    })
  })

  it('clears a stale copy-failure notice when a subsequent copy succeeds', async () => {
    const failWriter = vi.fn().mockResolvedValue(false)
    const okWriter = vi.fn().mockResolvedValue(true)

    await expect(copySelectionToClipboard('first', failWriter)).resolves.toBe(false)
    expect(getUiState().notice?.key).toBe(CLIPBOARD_COPY_FAILED_NOTICE_KEY)

    await expect(copySelectionToClipboard('second', okWriter)).resolves.toBe(true)
    expect(getUiState().notice).toBeNull()
  })

  it('restores a standing sticky notice after the copy-failure TTL expires', async () => {
    const sticky = {
      id: 'credits.warn90',
      key: 'credits.warn90',
      kind: 'sticky' as const,
      level: 'warn' as const,
      text: '⚠ 90% used'
    }
    patchUiState({ notice: sticky })

    reportClipboardCopyFailure(2000)
    // A second failure while active must not lose the original sticky notice.
    reportClipboardCopyFailure(2000)
    expect(getUiState().notice?.key).toBe(CLIPBOARD_COPY_FAILED_NOTICE_KEY)

    vi.advanceTimersByTime(2000)
    expect(getUiState().notice).toEqual(sticky)
  })

  it('does not overwrite a newer unrelated notice when the copy-failure TTL expires', () => {
    reportClipboardCopyFailure(2000)
    const newer = {
      id: 'credits.restored',
      key: 'credits.restored',
      kind: 'ttl' as const,
      level: 'success' as const,
      text: '✓ restored',
      ttl_ms: 8000
    }
    patchUiState({ notice: newer })

    vi.advanceTimersByTime(2000)
    expect(getUiState().notice).toEqual(newer)
  })
})
