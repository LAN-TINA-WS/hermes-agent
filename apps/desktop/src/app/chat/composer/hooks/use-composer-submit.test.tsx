import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $clarifyRequests } from '@/store/clarify'
import { type ComposerAttachment, createComposerAttachmentScope } from '@/store/composer'
import { $gateway } from '@/store/gateway'

import { requestComposerSubmit } from '../focus'
import { type ComposerScope, ComposerScopeProvider } from '../scope'

import { useComposerSubmit } from './use-composer-submit'

interface SubmitHarnessOptions {
  attachments?: ComposerAttachment[]
  busy?: boolean
  compacting?: boolean
  text?: string
}

function renderSubmitHook({
  attachments = [],
  busy = false,
  compacting = false,
  text = ''
}: SubmitHarnessOptions = {}) {
  const draftRef = { current: text }
  const editor = document.createElement('div')
  editor.dataset.slot = 'composer-rich-input'
  editor.textContent = text
  const editorRef = { current: editor }
  const onCancel = vi.fn()
  const onSteer = vi.fn(async () => true)
  const onSubmit = vi.fn(async () => true)
  const queueCurrentDraft = vi.fn(() => true)

  const clearDraft = vi.fn(() => {
    draftRef.current = ''
    editorRef.current!.textContent = ''
  })

  const hook = renderHook(() =>
    useComposerSubmit({
      activeQueueSessionKey: 'stored-session',
      activeQueueSessionKeyRef: { current: 'stored-session' },
      attachments,
      busy,
      compacting,
      clearDraft,
      disabled: false,
      draftRef,
      drainNextQueued: vi.fn(async () => false),
      editorRef,
      exitQueuedEdit: vi.fn(() => false),
      focusInput: vi.fn(),
      inputDisabled: false,
      loadIntoComposer: vi.fn(),
      onCancel,
      onSteer,
      onSubmit,
      queueCurrentDraft,
      queueEdit: null,
      queuedPrompts: [],
      sessionId: 'runtime-session',
      setComposerText: vi.fn(),
      stashAt: vi.fn()
    })
  )

  return { clearDraft, hook, onCancel, onSteer, onSubmit, queueCurrentDraft }
}

describe('useComposerSubmit busy-turn routing', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('steers a plain-text follow-up instead of queueing or stopping', async () => {
    const { hook, onCancel, onSteer, onSubmit, queueCurrentDraft } = renderSubmitHook({
      busy: true,
      text: 'change course'
    })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() => expect(onSteer).toHaveBeenCalledWith('change course'))
    expect(queueCurrentDraft).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('queues a plain-text follow-up while the active turn is compacting', () => {
    const { hook, onCancel, onSteer, onSubmit, queueCurrentDraft } = renderSubmitHook({
      busy: true,
      compacting: true,
      text: 'wait for the summary'
    })

    act(() => {
      hook.result.current.submitDraft()
    })

    expect(queueCurrentDraft).toHaveBeenCalledTimes(1)
    expect(onSteer).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('runs slash commands immediately while busy', async () => {
    const { clearDraft, hook, onCancel, onSteer, onSubmit, queueCurrentDraft } = renderSubmitHook({
      busy: true,
      text: '/compress preserve context'
    })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith('/compress preserve context', { composerScope: 'stored-session' })
    )
    expect(clearDraft).toHaveBeenCalledTimes(1)
    expect(onSteer).not.toHaveBeenCalled()
    expect(queueCurrentDraft).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('queues an attachment-bearing follow-up while busy', () => {
    const attachment: ComposerAttachment = { id: 'doc', kind: 'file', label: 'notes.txt' }

    const { hook, onCancel, onSteer, onSubmit, queueCurrentDraft } = renderSubmitHook({
      attachments: [attachment],
      busy: true,
      text: 'read this'
    })

    act(() => {
      hook.result.current.submitDraft()
    })

    expect(queueCurrentDraft).toHaveBeenCalledTimes(1)
    expect(onSteer).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('stops an active turn only with an empty composer', () => {
    const { hook, onCancel, onSteer, onSubmit, queueCurrentDraft } = renderSubmitHook({ busy: true })

    act(() => {
      hook.result.current.submitDraft()
    })

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onSteer).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(queueCurrentDraft).not.toHaveBeenCalled()
  })

  it('submits a normal turn while idle', async () => {
    const { hook, onCancel, onSteer, onSubmit, queueCurrentDraft } = renderSubmitHook({ text: 'ordinary question' })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith('ordinary question', {
        attachments: [],
        composerScope: 'stored-session'
      })
    )
    expect(onSteer).not.toHaveBeenCalled()
    expect(queueCurrentDraft).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('threads the loaded composer scope through onSubmit for the #59305 submit-time guard', async () => {
    const { hook, onSubmit } = renderSubmitHook({ text: 'hello' })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith('hello', expect.objectContaining({ composerScope: 'stored-session' }))
    )
  })
})

describe('useComposerSubmit with a clarify parked on the session', () => {
  const gatewayRequest = vi.fn(async () => ({ ok: true }))

  const parkClarify = (sessionId: string) => {
    $clarifyRequests.set({
      [sessionId]: { requestId: `req-${sessionId}`, question: 'which one?', choices: ['a', 'b'], sessionId }
    })
    $gateway.set({ request: gatewayRequest } as unknown as ReturnType<typeof $gateway.get>)
  }

  afterEach(() => {
    cleanup()
    gatewayRequest.mockClear()
    $clarifyRequests.set({})
    $gateway.set(null)
    vi.restoreAllMocks()
  })

  it('skips the question and still sends the typed message on an idle session', async () => {
    parkClarify('runtime-session')
    const { hook, onSubmit } = renderSubmitHook({ text: 'actually do this instead' })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() =>
      expect(gatewayRequest).toHaveBeenCalledWith('clarify.respond', {
        request_id: 'req-runtime-session',
        answer: ''
      })
    )
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith('actually do this instead', expect.objectContaining({ attachments: [] }))
    )
    expect($clarifyRequests.get()['runtime-session']).toBeUndefined()
  })

  it('skips the question before steering a busy turn', async () => {
    parkClarify('runtime-session')
    const { hook, onSteer } = renderSubmitHook({ busy: true, text: 'change course' })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() => expect(onSteer).toHaveBeenCalledWith('change course'))
    expect(gatewayRequest).toHaveBeenCalledWith('clarify.respond', { request_id: 'req-runtime-session', answer: '' })
  })

  it('leaves the question alone for an empty Enter (Stop, not an answer)', () => {
    parkClarify('runtime-session')
    const { hook, onCancel } = renderSubmitHook({ busy: true })

    act(() => {
      hook.result.current.submitDraft()
    })

    expect(gatewayRequest).not.toHaveBeenCalled()
    expect($clarifyRequests.get()['runtime-session']).toBeDefined()
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("leaves another session's question alone", async () => {
    parkClarify('other-session')
    const { hook, onSubmit } = renderSubmitHook({ text: 'unrelated message' })

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(gatewayRequest).not.toHaveBeenCalled()
    expect($clarifyRequests.get()['other-session']).toBeDefined()
  })
})

describe('useComposerSubmit Track 5 regressions (P0-1, P0-2)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('T5-P0-1: routes external requestComposerSubmit only to the matching ComposerScope target', async () => {
    const mainSubmit = vi.fn(async () => true)
    const tileSubmit = vi.fn(async () => true)

    const makeArgs = (onSubmit: typeof mainSubmit) => ({
      activeQueueSessionKey: 'stored',
      activeQueueSessionKeyRef: { current: 'stored' },
      attachments: [],
      busy: false,
      compacting: false,
      clearDraft: vi.fn(),
      disabled: false,
      draftRef: { current: '' },
      drainNextQueued: vi.fn(async () => false),
      editorRef: { current: document.createElement('div') },
      exitQueuedEdit: vi.fn(() => false),
      focusInput: vi.fn(),
      inputDisabled: false,
      loadIntoComposer: vi.fn(),
      onCancel: vi.fn(),
      onSteer: vi.fn(async () => true),
      onSubmit,
      queueCurrentDraft: vi.fn(() => true),
      queueEdit: null,
      queuedPrompts: [],
      sessionId: 'rt',
      setComposerText: vi.fn(),
      stashAt: vi.fn()
    })

    const tileScope: ComposerScope = {
      $awaitingInput: atom(false),
      $messages: atom([]),
      attachments: createComposerAttachmentScope(),
      target: 'tile:t1'
    }

    renderHook(() => useComposerSubmit(makeArgs(mainSubmit)))
    renderHook(() => useComposerSubmit(makeArgs(tileSubmit)), {
      wrapper: ({ children }) => <ComposerScopeProvider value={tileScope}>{children}</ComposerScopeProvider>
    })

    act(() => {
      requestComposerSubmit('ship to main', { target: 'main' })
    })

    await waitFor(() => expect(mainSubmit).toHaveBeenCalledTimes(1))
    expect(mainSubmit).toHaveBeenCalledWith('ship to main', { composerScope: 'stored' })
    expect(tileSubmit).not.toHaveBeenCalled()

    act(() => {
      requestComposerSubmit('ship to tile', { target: 'tile:t1' })
    })

    await waitFor(() => expect(tileSubmit).toHaveBeenCalledTimes(1))
    expect(tileSubmit).toHaveBeenCalledWith('ship to tile', { composerScope: 'stored' })
    expect(mainSubmit).toHaveBeenCalledTimes(1)
  })

  it('T5-P0-2: failed dispatchSubmit skips loadIntoComposer when activeQueueSessionKeyRef switched away', async () => {
    let resolveSubmit!: (accepted: boolean) => void
    const activeQueueSessionKeyRef = { current: 'session-A' as string | null }
    const loadIntoComposer = vi.fn()
    const stashAt = vi.fn()
    const draftRef = { current: 'hello from A' }
    const editor = document.createElement('div')
    editor.textContent = 'hello from A'

    const hook = renderHook(() =>
      useComposerSubmit({
        activeQueueSessionKey: 'session-A',
        activeQueueSessionKeyRef,
        attachments: [],
        busy: false,
        compacting: false,
        clearDraft: () => {
          draftRef.current = ''
          editor.textContent = ''
        },
        disabled: false,
        draftRef,
        drainNextQueued: vi.fn(async () => false),
        editorRef: { current: editor },
        exitQueuedEdit: vi.fn(() => false),
        focusInput: vi.fn(),
        inputDisabled: false,
        loadIntoComposer,
        onCancel: vi.fn(),
        onSteer: vi.fn(async () => true),
        onSubmit: () =>
          new Promise<boolean>(resolve => {
            resolveSubmit = resolve
          }),
        queueCurrentDraft: vi.fn(() => true),
        queueEdit: null,
        queuedPrompts: [],
        sessionId: 'rt-A',
        setComposerText: vi.fn(),
        stashAt
      })
    )

    act(() => {
      hook.result.current.submitDraft()
    })

    // User switches to session-B while session-A's submit is in flight.
    activeQueueSessionKeyRef.current = 'session-B'

    await act(async () => {
      resolveSubmit(false)
      await Promise.resolve()
    })

    expect(loadIntoComposer).not.toHaveBeenCalled()
    expect(stashAt).toHaveBeenCalledWith('session-A', expect.stringMatching(/^hello from A/), [])
  })

  it('steerDraft restores text into the composer when rejected during new-session creation (no queue key)', async () => {
    const loadIntoComposer = vi.fn()
    const draftRef = { current: 'follow-up before session exists' }
    const editor = document.createElement('div')
    editor.dataset.slot = 'composer-rich-input'
    editor.textContent = 'follow-up before session exists'

    const hook = renderHook(() =>
      useComposerSubmit({
        activeQueueSessionKey: null,
        activeQueueSessionKeyRef: { current: null },
        attachments: [],
        busy: true,
        compacting: false,
        clearDraft: () => {
          draftRef.current = ''
          editor.textContent = ''
        },
        disabled: false,
        draftRef,
        drainNextQueued: vi.fn(async () => false),
        editorRef: { current: editor },
        exitQueuedEdit: vi.fn(() => false),
        focusInput: vi.fn(),
        inputDisabled: false,
        loadIntoComposer,
        onCancel: vi.fn(),
        onSteer: vi.fn(async () => false),
        onSubmit: vi.fn(async () => true),
        queueCurrentDraft: vi.fn(() => false),
        queueEdit: null,
        queuedPrompts: [],
        sessionId: null,
        setComposerText: vi.fn(),
        stashAt: vi.fn()
      })
    )

    act(() => {
      hook.result.current.submitDraft()
    })

    await waitFor(() => expect(loadIntoComposer).toHaveBeenCalledWith('follow-up before session exists', []))
  })

  it('steerDraft does not overwrite text the user typed while a rejected steer was in flight', async () => {
    let resolveSteer!: (accepted: boolean) => void
    const loadIntoComposer = vi.fn()
    const draftRef = { current: 'first steer' }
    const editor = document.createElement('div')
    editor.dataset.slot = 'composer-rich-input'
    editor.textContent = 'first steer'

    const hook = renderHook(() =>
      useComposerSubmit({
        activeQueueSessionKey: null,
        activeQueueSessionKeyRef: { current: null },
        attachments: [],
        busy: true,
        compacting: false,
        clearDraft: () => {
          draftRef.current = ''
          editor.textContent = ''
        },
        disabled: false,
        draftRef,
        drainNextQueued: vi.fn(async () => false),
        editorRef: { current: editor },
        exitQueuedEdit: vi.fn(() => false),
        focusInput: vi.fn(),
        inputDisabled: false,
        loadIntoComposer,
        onCancel: vi.fn(),
        onSteer: () =>
          new Promise<boolean>(resolve => {
            resolveSteer = resolve
          }),
        onSubmit: vi.fn(async () => true),
        queueCurrentDraft: vi.fn(() => false),
        queueEdit: null,
        queuedPrompts: [],
        sessionId: null,
        setComposerText: vi.fn(),
        stashAt: vi.fn()
      })
    )

    act(() => {
      hook.result.current.submitDraft()
    })

    // User begins typing new text before the rejected steer resolves.
    draftRef.current = 'typing something else'
    editor.textContent = 'typing something else'

    await act(async () => {
      resolveSteer(false)
      await Promise.resolve()
    })

    expect(loadIntoComposer).not.toHaveBeenCalled()
  })
})
