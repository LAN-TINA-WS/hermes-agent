import { AssistantRuntimeProvider, ExportedMessageRepository, type ThreadMessage } from '@assistant-ui/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useIncrementalExternalStoreRuntime } from '@/lib/incremental-external-store-runtime'

import { Thread } from '.'

const createdAt = new Date('2026-05-01T00:00:00.000Z')

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal('ResizeObserver', TestResizeObserver)
vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
  window.setTimeout(() => callback(performance.now()), 0)
)
vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
vi.stubGlobal('CSS', { escape: (str: string) => str })

Element.prototype.scrollTo = function scrollTo() {}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function stubOffsetDimension(
  prop: 'offsetHeight' | 'offsetWidth',
  clientProp: 'clientHeight' | 'clientWidth',
  fallback: number
) {
  const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop)

  Object.defineProperty(HTMLElement.prototype, prop, {
    configurable: true,
    get() {
      return previous?.get?.call(this) || (this as HTMLElement)[clientProp] || fallback
    }
  })
}

stubOffsetDimension('offsetWidth', 'clientWidth', 800)
stubOffsetDimension('offsetHeight', 'clientHeight', 600)

function makeUser(id: string, text: string, custom: Record<string, unknown> = {}): ThreadMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    attachments: [],
    createdAt,
    metadata: { custom }
  } as ThreadMessage
}

function makeAssistant(
  id: string,
  text: string,
  opts: { custom?: Record<string, unknown>; error?: string } = {}
): ThreadMessage {
  return {
    id,
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    status: opts.error
      ? { type: 'incomplete', reason: 'error', error: opts.error }
      : { type: 'complete', reason: 'stop' },
    createdAt,
    metadata: {
      unstable_state: null,
      unstable_annotations: [],
      unstable_data: [],
      steps: [],
      custom: opts.custom ?? {}
    }
  } as ThreadMessage
}

function ThreadHarness({
  messages,
  onRestoreToMessage,
  sessionId = 'rt-a',
  sessionKey = 'stored-a'
}: {
  messages: ThreadMessage[]
  onRestoreToMessage?: (messageId: string, target?: { text?: string; userOrdinal?: number | null }) => void
  sessionId?: string
  sessionKey?: string
}) {
  const repository = ExportedMessageRepository.fromArray(messages)

  const runtime = useIncrementalExternalStoreRuntime<ThreadMessage>({
    messageRepository: repository,
    isRunning: false,
    setMessages: () => {},
    onNew: async () => {},
    onEdit: async () => {},
    onCancel: async () => {},
    onReload: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread onRestoreToMessage={onRestoreToMessage} sessionId={sessionId} sessionKey={sessionKey} />
    </AssistantRuntimeProvider>
  )
}

describe('Thread rewind UI gating, process-notification ordinal exclusion, and ConfirmDialog reset', () => {
  it('hides Restore/Edit on ancestor, compacted, queued, inflight-correction, and non-trailing unpersisted failed user rows and hides Reload on non-rewindable assistants', async () => {
    const onRestore = vi.fn()

    const messages: ThreadMessage[] = [
      makeUser('row-1-user', 'ancestor prompt', { rewindable: false, rowId: 1 }),
      makeAssistant('row-2-assistant', 'ancestor reply', { custom: { rewindable: false, rowId: 2 } }),
      makeUser('user-failed-old', 'failed unpersisted old'),
      makeAssistant('assistant-err-old', '', { error: 'network error' }),
      makeUser('proc-note', '[IMPORTANT: Background process proc_1 completed normally (exit code 0)]'),
      makeUser('row-10-user', 'active tip prompt', { rowId: 10 }),
      makeAssistant('row-11-assistant', 'active tip reply', { custom: { rowId: 11 } }),
      makeUser('user-inflight-correction-0-rt-a', 'mid-turn correction', { rewindable: false }),
      makeUser('user-queued-rt-a', 'queued next turn', { rewindable: false })
    ]

    render(<ThreadHarness messages={messages} onRestoreToMessage={onRestore} />)

    // Only the single active-tip rewindable user turn exposes Edit & Restore
    const editButtons = await screen.findAllByRole('button', { name: 'Edit message' })
    expect(editButtons).toHaveLength(1)
    expect(editButtons[0].textContent).toContain('active tip prompt')

    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore checkpoint' })
    expect(restoreButtons).toHaveLength(1)

    // Non-rewindable ancestor assistant hides Refresh/Reload; active assistant still has Refresh/Reload
    const refreshButtons = screen.getAllByRole('button', { name: 'Refresh' })
    expect(refreshButtons).toHaveLength(1)

    // Clicking Restore on active tip prompt passes userOrdinal=0 (excluding ancestor, queued, correction, and process notification!)
    fireEvent.click(restoreButtons[0])
    const confirmBtn = await screen.findByRole('button', { name: 'Restore & rerun' })
    fireEvent.click(confirmBtn)
    await waitFor(() => {
      expect(onRestore).toHaveBeenCalledWith('row-10-user', {
        text: 'active tip prompt',
        userOrdinal: 0
      })
    })
  })

  it('closes restore ConfirmDialog when sessionId or sessionKey changes so Confirm cannot target the new session', async () => {
    const onRestore = vi.fn()
    const messages = [
      makeUser('row-10-user', 'session A prompt', { rowId: 10 }),
      makeAssistant('row-11-assistant', 'session A reply', { custom: { rowId: 11 } })
    ]

    const { rerender } = render(
      <ThreadHarness messages={messages} onRestoreToMessage={onRestore} sessionId="rt-a" sessionKey="stored-a" />
    )

    // Open confirm dialog in Session A
    fireEvent.click(await screen.findByRole('button', { name: 'Restore checkpoint' }))
    expect(await screen.findByRole('button', { name: 'Restore & rerun' })).toBeTruthy()

    // Switch to Session B while the dialog is still open
    rerender(
      <ThreadHarness
        messages={[makeUser('row-20-user', 'session B prompt', { rowId: 20 })]}
        onRestoreToMessage={onRestore}
        sessionId="rt-b"
        sessionKey="stored-b"
      />
    )

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Restore & rerun' })).toBeNull()
    })
    expect(onRestore).not.toHaveBeenCalled()
  })
})
