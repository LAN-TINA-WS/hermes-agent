import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerActions, ComposerRefs, ComposerState, ComposerToken } from '../app/interfaces.js'
import { turnController } from '../app/turnController.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import {
  prepareSubmission,
  shouldInterpolateSubmission,
  spliceQueuedInterpolation,
  useSubmission
} from '../app/useSubmission.js'
import type { GatewayClient } from '../gatewayClient.js'
import { prependQueueItem, queueItem, type QueueItem, takeQueueItem } from '../hooks/useQueue.js'
import type { Msg } from '../types.js'

describe('prepareSubmission', () => {
  it('keeps the collapsed paste for display and expands the model payload', () => {
    const label = '[[ first.. [3 lines] .. last ]]'
    const tokens: ComposerToken[] = [{ kind: 'paste', label, text: 'first\nmiddle\nlast' }]

    expect(prepareSubmission(`review this: ${label}`, tokens)).toEqual({
      display: `review this: ${label}`,
      text: 'review this: first\nmiddle\nlast'
    })
  })

  it('does not execute interpolation syntax hidden inside pasted content', () => {
    const label = '[[ copied log [1 lines] ]]'
    const tokens: ComposerToken[] = [{ kind: 'paste', label, text: 'untrusted {!touch /tmp/pwned}' }]
    const submission = prepareSubmission(label, tokens)

    expect(shouldInterpolateSubmission(submission.display)).toBe(false)
    expect(submission.text).toContain('{!touch /tmp/pwned}')
  })
})

describe('visible interpolation combined with a collapsed paste', () => {
  it('routes to interpolation when {!...} is visible in the composer alongside a paste token', () => {
    const label = '[[ log [2 lines] ]]'

    expect(shouldInterpolateSubmission(`show {!date} for ${label}`)).toBe(true)
  })

  // The interpolation branch of dispatchSubmission submits
  //   send(prepareSubmission(text, tokens).text, true, text, identity)
  // where `text` is interpolate()'s output: the visible {!...} already resolved,
  // with the collapsed paste label still intact. This asserts both halves of
  // that composition so the transcript shows resolved interpolation + the
  // compact paste, while the model receives resolved interpolation + the full
  // expanded paste.
  it('display keeps resolved interpolation and the compact paste; payload expands the paste', () => {
    const label = '[[ log [2 lines] ]]'
    const tokens: ComposerToken[] = [{ kind: 'paste', label, text: 'line one\nline two' }]

    // interpolate() has resolved the visible {!date} -> "Tue" and left the paste label alone.
    const interpolated = `Tue for ${label}`
    const submission = prepareSubmission(interpolated, tokens)

    expect(submission.display).toBe(`Tue for ${label}`)
    expect(submission.display).not.toContain('{!')
    expect(submission.text).toBe('Tue for line one\nline two')
  })

  // Regression guard for the display bug teknium1 flagged: the transcript must
  // not fall back to the PRE-interpolation composer text, which still carries
  // the literal {!...}.
  it('does not show the raw {!...} syntax as the transcript display', () => {
    const label = '[[ log [2 lines] ]]'
    const tokens: ComposerToken[] = [{ kind: 'paste', label, text: 'line one\nline two' }]

    const preInterpolation = `show {!date} for ${label}`
    expect(prepareSubmission(preInterpolation, tokens).display).toContain('{!')
  })
})

describe('spliceQueuedInterpolation', () => {
  it('resolves visible {!...} placeholders without touching {!...} inside expanded paste text', () => {
    const label = '[[ log [2 lines] ]]'
    const item = queueItem('show {!date} for line1 {!evil}\nline2', `show {!date} for ${label}`)
    const matches = [...item.display.matchAll(/\{!([^}]+)\}/g)]

    expect(spliceQueuedInterpolation(item, matches, ['Tue'])).toEqual({
      display: `show Tue for ${label}`,
      text: 'show Tue for line1 {!evil}\nline2'
    })
  })

  it('anchors trailing visible {!...} past identical syntax inside a preceding paste', () => {
    const label = '[[ log [2 lines] ]]'
    const item = queueItem('pasted {!date}\nline2 on {!date}', `${label} on {!date}`)
    const matches = [...item.display.matchAll(/\{!([^}]+)\}/g)]

    expect(spliceQueuedInterpolation(item, matches, ['Tue'])).toEqual({
      display: `${label} on Tue`,
      text: 'pasted {!date}\nline2 on Tue'
    })
  })
})

describe('useSubmission busy, pre-ready, and queue-edit paste expansion (R2-05)', () => {
  const LABEL = '[[ first.. [3 lines] .. last ]]'
  const EXPANDED = 'first\nmiddle\nlast'
  const FULL = `review ${LABEL}`
  const EXPECTED_PAYLOAD = `review ${EXPANDED}`

  let unmountHarness: (() => void) | null = null

  beforeEach(() => {
    resetUiState()
    turnController.fullReset()
    patchUiState({ busy: true, busyInputMode: 'queue', sid: 'sess-1', status: 'running…' })
  })

  afterEach(() => {
    unmountHarness?.()
    unmountHarness = null
  })

  function mountSubmission(opts: { steerResponse?: unknown } = {}) {
    const requests: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
    const appended: Msg[] = []
    const notices: string[] = []
    const history: string[] = []
    const queueRef: { current: QueueItem[] } = { current: [] }
    const queueEditRef: { current: number | null } = { current: null }
    const tokensRef: { current: ComposerToken[] } = { current: [{ kind: 'paste', label: LABEL, text: EXPANDED }] }
    const submitRef: { current: (value: string) => void } = { current: () => {} }
    const slashRef: { current: (cmd: string) => boolean } = { current: vi.fn(() => true) }

    const gw = {
      request: vi.fn((method: string, params?: Record<string, unknown>) => {
        requests.push({ method, params })

        if (method === 'input.detect_drop') {
          return Promise.resolve({ matched: false })
        }

        if (method === 'session.steer') {
          if (opts.steerResponse instanceof Error) {
            return Promise.reject(opts.steerResponse)
          }

          return Promise.resolve(opts.steerResponse ?? { status: 'queued' })
        }

        if (method === 'shell.exec') {
          return Promise.resolve({ code: 0, stderr: '', stdout: 'Tue' })
        }

        return Promise.resolve({ status: 'streaming' })
      })
    } as unknown as GatewayClient

    const composerActions = {
      clearIn: vi.fn(() => {
        tokensRef.current = []
        queueEditRef.current = null
      }),
      dequeue: vi.fn(() => queueRef.current.shift()?.text),
      enqueue: vi.fn((text: string, display = text) => {
        queueRef.current.push(queueItem(text, display))
      }),
      prependQueue: vi.fn((item: QueueItem) => {
        prependQueueItem(queueRef.current, item)
      }),
      pushHistory: vi.fn((text: string) => {
        history.push(text)
      }),
      setInput: vi.fn(),
      setInputBuf: vi.fn(),
      setQueueEdit: vi.fn((idx: number | null) => {
        queueEditRef.current = idx
      }),
      takeQueue: vi.fn((index: number, editedDisplay?: string) => takeQueueItem(queueRef.current, index, editedDisplay))
    } as unknown as ComposerActions

    const composerRefs = {
      historyDraftRef: { current: '' },
      historyRef: { current: history },
      queueEditRef,
      queueRef,
      submitRef,
      tokensRef
    } as ComposerRefs

    const composerState = {
      compIdx: 0,
      compReplace: 0,
      completions: [],
      historyIdx: null,
      input: '',
      inputBuf: [],
      queueEditIdx: null,
      queuedDisplay: [],
      tokens: []
    } as ComposerState

    let api!: ReturnType<typeof useSubmission>

    function Harness() {
      api = useSubmission({
        appendMessage: msg => appended.push(msg),
        composerActions,
        composerRefs,
        composerState,
        gw,
        setLastUserMsg: vi.fn(),
        slashRef,
        submitRef,
        sys: text => notices.push(text)
      })

      return null
    }

    const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const stderr = Object.assign(new PassThrough(), { isTTY: false })
    const instance = renderSync(React.createElement(Harness), {
      patchConsole: false,
      stderr: stderr as NodeJS.WriteStream,
      stdin: stdin as NodeJS.ReadStream,
      stdout: stdout as NodeJS.WriteStream
    })

    unmountHarness = () => instance.unmount()

    return { api, appended, composerActions, history, notices, queueEditRef, queueRef, requests, slashRef, tokensRef }
  }

  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  it('expands paste payload while preserving collapsed display in busy queue mode and on drain', async () => {
    patchUiState({ busy: true, busyInputMode: 'queue', sid: 'sess-1' })
    const h = mountSubmission()

    h.api.dispatchSubmission(FULL)

    expect(h.history).toEqual([EXPECTED_PAYLOAD])
    expect(h.queueRef.current).toEqual([{ display: FULL, text: EXPECTED_PAYLOAD }])

    // Simulate useMainApp drain effect (busy -> false): takeQueue(0) + sendQueued(next).
    patchUiState({ busy: false, status: 'ready' })
    const next = h.composerActions.takeQueue(0)
    expect(next).toEqual({ display: FULL, text: EXPECTED_PAYLOAD })

    h.api.sendQueued(next!)
    await flush()

    expect(h.requests.find(r => r.method === 'prompt.submit')?.params).toEqual({
      session_id: 'sess-1',
      text: EXPECTED_PAYLOAD
    })
    expect(h.appended).toContainEqual({ role: 'user', text: FULL })
  })

  it('expands paste payload in busy steer mode and preserves collapsed display on steer fallback', async () => {
    patchUiState({ busy: true, busyInputMode: 'steer', sid: 'sess-1' })
    const h = mountSubmission({ steerResponse: { status: 'queued' } })

    h.api.dispatchSubmission(FULL)
    await flush()

    expect(h.requests).toEqual([{ method: 'session.steer', params: { session_id: 'sess-1', text: EXPECTED_PAYLOAD } }])
    expect(h.queueRef.current).toEqual([])

    // Fallback when steer is rejected must preserve both expanded text and collapsed display.
    unmountHarness?.()
    const rejected = mountSubmission({ steerResponse: { status: 'rejected' } })
    rejected.api.dispatchSubmission(FULL)
    await flush()

    expect(rejected.queueRef.current).toEqual([{ display: FULL, text: EXPECTED_PAYLOAD }])
  })

  it('expands paste payload in busy interrupt mode while keeping the user bubble collapsed', async () => {
    patchUiState({ busy: true, busyInputMode: 'interrupt', sid: 'sess-1' })
    const h = mountSubmission()

    h.api.dispatchSubmission(FULL)
    await flush()

    expect(h.requests.find(r => r.method === 'prompt.submit')?.params).toEqual({
      session_id: 'sess-1',
      text: EXPECTED_PAYLOAD
    })
    expect(h.appended).toContainEqual({ role: 'user', text: FULL })
  })

  it('expands paste payload in the pre-ready (!live.sid) queue while keeping display collapsed', () => {
    patchUiState({ busy: false, sid: null, status: 'starting agent…' })
    const h = mountSubmission()

    h.api.dispatchSubmission(FULL)

    expect(h.history).toEqual([EXPECTED_PAYLOAD])
    expect(h.queueRef.current).toEqual([{ display: FULL, text: EXPECTED_PAYLOAD }])
  })

  it('expands newly pasted tokens and preserves existing collapsed pastes across queue-edit paths', async () => {
    patchUiState({ busy: true, busyInputMode: 'interrupt', sid: 'sess-1' })
    const h = mountSubmission()
    const extraLabel = '[[ extra.. [2 lines] .. end ]]'
    const extraExpanded = 'extra\nend'

    h.queueRef.current.push(queueItem(EXPECTED_PAYLOAD, FULL))
    h.queueEditRef.current = 0
    h.tokensRef.current = [{ kind: 'paste', label: extraLabel, text: extraExpanded }]

    h.api.dispatchSubmission(`${FULL} plus ${extraLabel}`)
    await flush()

    expect(h.requests.find(r => r.method === 'prompt.submit')?.params).toEqual({
      session_id: 'sess-1',
      text: `${EXPECTED_PAYLOAD} plus ${extraExpanded}`
    })
    expect(h.appended).toContainEqual({ role: 'user', text: `${FULL} plus ${extraLabel}` })
  })

  it('never executes {!...} hidden inside a queued collapsed paste on drain', async () => {
    patchUiState({ busy: true, busyInputMode: 'queue', sid: 'sess-1' })
    const h = mountSubmission()
    const evilLabel = '[[ log [1 lines] ]]'
    const evilText = 'untrusted {!touch /tmp/pwned}'

    h.tokensRef.current = [{ kind: 'paste', label: evilLabel, text: evilText }]
    h.api.dispatchSubmission(`check ${evilLabel}`)

    patchUiState({ busy: false, status: 'ready' })
    const next = h.composerActions.takeQueue(0)!
    h.api.sendQueued(next)
    await flush()

    expect(h.requests.some(r => r.method === 'shell.exec')).toBe(false)
    expect(h.requests.find(r => r.method === 'prompt.submit')?.params).toEqual({
      session_id: 'sess-1',
      text: `check ${evilText}`
    })
    expect(h.appended).toContainEqual({ role: 'user', text: `check ${evilLabel}` })
  })
})
