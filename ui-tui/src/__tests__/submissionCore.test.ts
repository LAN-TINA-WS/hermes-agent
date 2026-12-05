import { beforeEach, describe, expect, it, vi } from 'vitest'

import { isSessionBusyError, markSubmitting, submitPrompt, type SubmitPromptDeps } from '../app/submissionCore.js'
import { turnController } from '../app/turnController.js'
import { getUiState, patchUiState, resetUiState } from '../app/uiStore.js'
import type { GatewayClient } from '../gatewayClient.js'

// A gateway double whose `input.detect_drop` (and optionally `prompt.submit`)
// resolution we control, so we can observe UI state DURING the async gap — the
// exact window the queue-mode and session-switch races lived in.
function makeDeferredGateway() {
  let resolveDrop: (v: unknown) => void = () => {}
  let rejectDrop: (e: Error) => void = () => {}
  let resolveSubmit: (v: unknown) => void = () => {}
  let rejectSubmit: (e: Error) => void = () => {}
  let deferSubmit = false

  const dropPromise = new Promise((res, rej) => {
    resolveDrop = res
    rejectDrop = rej
  })

  const submitPromise = new Promise((res, rej) => {
    resolveSubmit = res
    rejectSubmit = rej
  })

  const calls: string[] = []
  const requests: Array<{ method: string; params: Record<string, unknown> | undefined }> = []

  const gw = {
    request: vi.fn((method: string, params?: Record<string, unknown>) => {
      calls.push(method)
      requests.push({ method, params })

      if (method === 'input.detect_drop') {
        return dropPromise
      }

      if (method === 'prompt.submit' && deferSubmit) {
        return submitPromise
      }

      // prompt.submit et al: resolve immediately with a success shape.
      return Promise.resolve({ status: 'streaming' })
    })
  } as unknown as GatewayClient

  return {
    calls,
    gw,
    rejectDrop: (e: Error) => rejectDrop(e),
    rejectSubmit: (e: Error) => rejectSubmit(e),
    requests,
    resolveDrop: (v: unknown = { matched: false }) => resolveDrop(v),
    resolveSubmit: (v: unknown = { status: 'streaming' }) => resolveSubmit(v),
    setDeferSubmit: (v: boolean) => {
      deferSubmit = v
    }
  }
}

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function makeDeps(gw: GatewayClient, over: Partial<SubmitPromptDeps> = {}): SubmitPromptDeps {
  return {
    appendMessage: vi.fn(),
    enqueue: vi.fn(),
    expand: (t: string) => t,
    gw,
    setLastUserMsg: vi.fn(),
    sys: vi.fn(),
    ...over
  }
}

describe('submissionCore.submitPrompt — synchronous busy (queue-race fix)', () => {
  beforeEach(() => {
    resetUiState()
    patchUiState({ sid: 'sess-1' })
  })

  it('flips busy=true SYNCHRONOUSLY, before input.detect_drop resolves', () => {
    const { gw, resolveDrop } = makeDeferredGateway()

    expect(getUiState().busy).toBe(false)

    submitPrompt('hello', makeDeps(gw))

    // The critical invariant: busy is already true even though the
    // detect_drop RPC has NOT resolved yet. This is what makes a second,
    // rapid submit take the local-enqueue branch instead of racing a second
    // prompt.submit onto the backend.
    expect(getUiState().busy).toBe(true)
    expect(getUiState().status).toBe('running…')

    resolveDrop()
  })

  it('regression: two back-to-back sends — the SECOND sees busy=true in the gap', async () => {
    const { gw, resolveDrop } = makeDeferredGateway()

    // Emulate dispatchSubmission's routing decision: it sends only when
    // busy===false, otherwise it would enqueue. We assert the state the
    // router reads, which is the real regression.
    submitPrompt('first message', makeDeps(gw))

    // Before the fix, busy was still false here (set only inside detect_drop's
    // .then), so a second Enter would wrongly route into send() again.
    const busyWhenSecondArrives = getUiState().busy
    expect(busyWhenSecondArrives).toBe(true)

    resolveDrop()
    await Promise.resolve()
  })

  it('does not submit when there is no session, and does not mark busy', () => {
    resetUiState() // sid: null
    const { gw, calls } = makeDeferredGateway()
    const sys = vi.fn()

    submitPrompt('hello', makeDeps(gw, { sys }))

    expect(getUiState().busy).toBe(false)
    expect(sys).toHaveBeenCalledWith('session not ready yet')
    expect(calls).not.toContain('input.detect_drop')
  })

  it('after detect_drop resolves (no file), it issues prompt.submit', async () => {
    const { calls, gw, resolveDrop } = makeDeferredGateway()

    submitPrompt('hi there', makeDeps(gw))
    expect(calls).toEqual(['input.detect_drop'])

    resolveDrop({ matched: false })
    await Promise.resolve()
    await Promise.resolve()

    expect(calls).toContain('prompt.submit')
  })
})

describe('submissionCore.submitPrompt — session switch during preflight (R2-03)', () => {
  beforeEach(() => {
    resetUiState()
    turnController.fullReset()
    patchUiState({ busy: false, sid: 'sess-A', status: 'ready' })
  })

  it('cancels stale preflight when active session switches to an idle session before detect_drop resolves', async () => {
    const { gw, requests, resolveDrop } = makeDeferredGateway()
    const deps = makeDeps(gw)

    submitPrompt('prompt authored in A', deps)
    expect(requests).toEqual([
      { method: 'input.detect_drop', params: { session_id: 'sess-A', text: 'prompt authored in A' } }
    ])

    // Switch to idle Session B while input.detect_drop(A) is still in flight.
    patchUiState({ busy: false, sid: 'sess-B', status: 'ready' })

    resolveDrop({ matched: false })
    await flushMicrotasks()

    expect(requests.filter(r => r.method === 'prompt.submit')).toEqual([])
    expect(deps.appendMessage).not.toHaveBeenCalled()
    expect(deps.setLastUserMsg).not.toHaveBeenCalled()
    expect(getUiState().sid).toBe('sess-B')
    expect(getUiState().busy).toBe(false)
    expect(getUiState().status).toBe('ready')
    expect(deps.sys).toHaveBeenCalledWith('submission cancelled: active session changed')
  })

  it('cancels stale preflight even when detect_drop matches or rejects after session switch', async () => {
    const matched = makeDeferredGateway()
    const matchedDeps = makeDeps(matched.gw)

    submitPrompt('/tmp/file.txt', matchedDeps)
    patchUiState({ busy: false, sid: 'sess-B', status: 'ready' })
    matched.resolveDrop({ matched: true, text: 'read /tmp/file.txt' })
    await flushMicrotasks()

    expect(matched.requests.filter(r => r.method === 'prompt.submit')).toEqual([])
    expect(matchedDeps.appendMessage).not.toHaveBeenCalled()
    expect(matchedDeps.sys).toHaveBeenCalledWith('submission cancelled: active session changed')

    patchUiState({ busy: false, sid: 'sess-A', status: 'ready' })
    const failed = makeDeferredGateway()
    const failedDeps = makeDeps(failed.gw)

    submitPrompt('prompt on failed drop', failedDeps)
    patchUiState({ busy: false, sid: 'sess-B', status: 'ready' })
    failed.rejectDrop(new Error('rpc timeout'))
    await flushMicrotasks()

    expect(failed.requests.filter(r => r.method === 'prompt.submit')).toEqual([])
    expect(failedDeps.appendMessage).not.toHaveBeenCalled()
    expect(failedDeps.sys).toHaveBeenCalledWith('submission cancelled: active session changed')
  })

  it('never pollutes a busy target session transcript, busy flag, or streaming buffer', async () => {
    const { gw, requests, resolveDrop } = makeDeferredGateway()
    const deps = makeDeps(gw)

    submitPrompt('prompt for A', deps)

    // Switch to Session B which is actively streaming.
    patchUiState({ busy: true, sid: 'sess-B', status: 'running…' })
    turnController.bufRef = 'B streaming partial'

    resolveDrop({ matched: false })
    await flushMicrotasks()

    expect(requests.filter(r => r.method === 'prompt.submit')).toEqual([])
    expect(deps.appendMessage).not.toHaveBeenCalled()
    expect(getUiState().sid).toBe('sess-B')
    expect(getUiState().busy).toBe(true)
    expect(getUiState().status).toBe('running…')
    expect(turnController.bufRef).toBe('B streaming partial')
    expect(deps.sys).toHaveBeenCalledWith('submission cancelled: active session changed')
  })

  it('cancels stale preflight if the user switches A -> B -> A before detect_drop resolves', async () => {
    const { gw, requests, resolveDrop } = makeDeferredGateway()
    const deps = makeDeps(gw)

    submitPrompt('stale prompt in A', deps)

    patchUiState({ busy: false, sid: 'sess-B', status: 'ready' })
    patchUiState({ busy: false, sid: 'sess-A', status: 'ready' })

    resolveDrop({ matched: false })
    await flushMicrotasks()

    expect(requests.filter(r => r.method === 'prompt.submit')).toEqual([])
    expect(deps.appendMessage).not.toHaveBeenCalled()
    expect(getUiState().busy).toBe(false)
    expect(deps.sys).toHaveBeenCalledWith('submission cancelled: active session changed')
  })

  it('releases the optimistic busy latch cleanly when the active session closes mid-preflight', async () => {
    const { gw, requests, resolveDrop } = makeDeferredGateway()
    const deps = makeDeps(gw)

    submitPrompt('prompt before close', deps)
    expect(getUiState().busy).toBe(true)

    // Session closed / disconnected without clearing the optimistic busy flag.
    patchUiState({ sid: null })

    resolveDrop({ matched: false })
    await flushMicrotasks()

    expect(requests.filter(r => r.method === 'prompt.submit')).toEqual([])
    expect(deps.appendMessage).not.toHaveBeenCalled()
    expect(getUiState().busy).toBe(false)
    expect(getUiState().status).toBe('ready')
    expect(deps.sys).toHaveBeenCalledWith('submission cancelled: session closed before send')
  })

  it('ignores late prompt.submit settle/error callbacks once active session has moved to B', async () => {
    const { gw, rejectSubmit, requests, resolveDrop, setDeferSubmit } = makeDeferredGateway()
    setDeferSubmit(true)
    const deps = makeDeps(gw)

    submitPrompt('prompt sent to A', deps)
    resolveDrop({ matched: false })
    await flushMicrotasks()

    // prompt.submit went strictly to sess-A while sess-A was still active.
    expect(requests).toEqual([
      { method: 'input.detect_drop', params: { session_id: 'sess-A', text: 'prompt sent to A' } },
      { method: 'prompt.submit', params: { session_id: 'sess-A', text: 'prompt sent to A' } }
    ])

    // Now switch to busy Session B before prompt.submit(A) finishes.
    patchUiState({ busy: true, sid: 'sess-B', status: 'running…' })

    rejectSubmit(new Error('session busy'))
    await flushMicrotasks()

    // Late rejection from A must not enqueue into B or clobber B's status/notices.
    expect(deps.enqueue).not.toHaveBeenCalled()
    expect(deps.sys).not.toHaveBeenCalled()
    expect(getUiState().sid).toBe('sess-B')
    expect(getUiState().busy).toBe(true)
    expect(getUiState().status).toBe('running…')
  })

  it('ignores late voice_stopped response from A after switching to busy Session B', async () => {
    const { gw, resolveDrop, resolveSubmit, setDeferSubmit } = makeDeferredGateway()
    setDeferSubmit(true)
    const deps = makeDeps(gw)

    submitPrompt('stop voice in A', deps)
    resolveDrop({ matched: false })
    await flushMicrotasks()

    patchUiState({ busy: true, sid: 'sess-B', status: 'running…' })
    resolveSubmit({ status: 'stopped', voice_stopped: true })
    await flushMicrotasks()

    expect(getUiState().sid).toBe('sess-B')
    expect(getUiState().busy).toBe(true)
    expect(getUiState().status).toBe('running…')
  })
})

describe('submissionCore.markSubmitting', () => {
  beforeEach(() => resetUiState())

  it('sets busy + running status', () => {
    markSubmitting()
    expect(getUiState().busy).toBe(true)
    expect(getUiState().status).toBe('running…')
  })
})

describe('submissionCore.isSessionBusyError', () => {
  it('matches the legacy busy rejections but not arbitrary errors', () => {
    expect(isSessionBusyError(new Error('session busy'))).toBe(true)
    expect(isSessionBusyError(new Error('waiting for model response'))).toBe(true)
    expect(isSessionBusyError(new Error('some other failure'))).toBe(false)
    expect(isSessionBusyError('not an error')).toBe(false)
  })
})
