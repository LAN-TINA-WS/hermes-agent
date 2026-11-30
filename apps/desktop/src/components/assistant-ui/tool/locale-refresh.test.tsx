import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider, setRuntimeI18nLocale, TRANSLATIONS, useI18n } from '@/i18n'
import { clearDismissedToolRows } from '@/store/tool-dismiss'
import { $toolDisclosureStates } from '@/store/tool-view'

import { Thread } from '../thread'

const createdAt = new Date('2026-06-03T00:00:00.000Z')

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal('ResizeObserver', NoopResizeObserver)
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 0))
vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))

Element.prototype.scrollTo = function scrollTo() {}
Element.prototype.animate = function animate() {
  return { cancel: () => {}, finished: Promise.resolve() } as unknown as Animation
}

function LocaleSwitchBar() {
  const { locale, setLocale } = useI18n()

  return (
    <div>
      <span data-testid="active-locale">{locale}</span>
      <button onClick={() => void setLocale('zh')} type="button">
        switch-zh
      </button>
    </div>
  )
}

function LocaleThreadHarness({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime({
    isRunning: false,
    messages,
    convertMessage: message => message,
    onNew: async () => {}
  })

  return (
    <I18nProvider configClient={null} initialLocale="en">
      <LocaleSwitchBar />
      <AssistantRuntimeProvider runtime={runtime}>
        <Thread sessionKey="locale-test" />
      </AssistantRuntimeProvider>
    </I18nProvider>
  )
}

function settledToolsMessage(): ThreadMessage {
  return {
    id: 'assistant-locale-1',
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'read-1',
        toolName: 'read_file',
        args: { path: '/tmp/alpha.ts' },
        argsText: JSON.stringify({ path: '/tmp/alpha.ts' }),
        result: { content: 'export const alpha = 1' }
      },
      {
        type: 'tool-call',
        toolCallId: 'read-2',
        toolName: 'read_file',
        args: { path: '/tmp/beta.ts' },
        argsText: JSON.stringify({ path: '/tmp/beta.ts' }),
        result: { content: 'export const beta = 2' }
      },
      {
        type: 'tool-call',
        toolCallId: 'delegate-1',
        toolName: 'delegate_task',
        args: { tasks: [{}] },
        argsText: JSON.stringify({ tasks: [{}] }),
        result: { results: [{ status: 'completed', summary: 'ok' }] }
      }
    ],
    status: { type: 'complete', reason: 'stop' },
    createdAt,
    metadata: {
      unstable_state: null,
      unstable_annotations: [],
      unstable_data: [],
      steps: [],
      custom: {}
    }
  } as ThreadMessage
}

describe('assistant-ui tool locale refresh', () => {
  afterEach(() => {
    cleanup()
    $toolDisclosureStates.set({})
    clearDismissedToolRows()
    setRuntimeI18nLocale('en')
  })

  it('refreshes collapsed tool run summary, tool entry titles, and delegate fallback labels when locale switches', async () => {
    render(<LocaleThreadHarness messages={[settledToolsMessage()]} />)

    expect(screen.getByTestId('active-locale').textContent).toBe('en')
    expect(screen.getByText('Explored 2 files')).toBeTruthy()
    expect(screen.getByText(TRANSLATIONS.en.chatExtras.delegatedTaskIndexed(1))).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'switch-zh' }))

    await waitFor(() => expect(screen.getByTestId('active-locale').textContent).toBe('zh'))

    const zhRunSummary = `${TRANSLATIONS.zh.assistantExtras.runSummary.categories.explore.past} 2 ${TRANSLATIONS.zh.assistantExtras.runSummary.categories.explore.plural}`
    expect(screen.getByText(zhRunSummary)).toBeTruthy()
    expect(screen.getByText(TRANSLATIONS.zh.chatExtras.delegatedTaskIndexed(1))).toBeTruthy()

    // Expand the run and check the individual read_file row title updated to zh too.
    fireEvent.click(screen.getByText(zhRunSummary))

    const expectedReadTitle = TRANSLATIONS.zh.assistant.tool.titleTemplates.actionTarget(
      TRANSLATIONS.zh.assistant.tool.actions.read,
      'alpha.ts'
    )

    await waitFor(() => expect(screen.getByText(expectedReadTitle)).toBeTruthy())
  })
})
