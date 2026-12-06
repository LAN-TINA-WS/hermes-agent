import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ApiModule from './api'
import { $boardSlug, taskKey } from './api'
import { TaskDrawer } from './drawer'
import { KANBAN_LOCALES } from './i18n'
import type { KanbanTaskDetail, TaskEstimate } from './types'

const apiMocks = vi.hoisted(() => ({
  addComment: vi.fn(),
  deleteTask: vi.fn(),
  estimateTask: vi.fn(),
  fetchLog: vi.fn(async () => ({ lines: [] })),
  fetchProfiles: vi.fn(async () => []),
  fetchTask: vi.fn(),
  patchTask: vi.fn(),
  reassignTask: vi.fn(),
  reclaimTask: vi.fn(),
  uploadAttachment: vi.fn()
}))

vi.mock('./api', async importActual => {
  const actual = await importActual<typeof ApiModule>()

  return {
    ...actual,
    addComment: (...args: unknown[]) => apiMocks.addComment(...args),
    deleteTask: (...args: unknown[]) => apiMocks.deleteTask(...args),
    estimateTask: (...args: unknown[]) => apiMocks.estimateTask(...args),
    fetchLog: () => apiMocks.fetchLog(),
    fetchProfiles: () => apiMocks.fetchProfiles(),
    fetchTask: (id: string) => apiMocks.fetchTask(id),
    patchTask: (...args: unknown[]) => apiMocks.patchTask(...args),
    reassignTask: (...args: unknown[]) => apiMocks.reassignTask(...args),
    reclaimTask: (...args: unknown[]) => apiMocks.reclaimTask(...args),
    uploadAttachment: (...args: unknown[]) => apiMocks.uploadAttachment(...args)
  }
})

function makeDetail(id: string, body: string): KanbanTaskDetail {
  return {
    attachments: [],
    comments: [],
    events: [],
    links: { children: [], parents: [] },
    runs: [],
    task: {
      body,
      id,
      status: 'triage',
      title: `Task ${id}`
    }
  } as unknown as KanbanTaskDetail
}

describe('#13: Kanban TaskDrawer task-switch state isolation & mutation safety', () => {
  let qc: QueryClient

  beforeEach(() => {
    $boardSlug.set('board-1')
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(taskKey('board-1', 'task-a'), makeDetail('task-a', 'Body A'))
    qc.setQueryData(taskKey('board-1', 'task-b'), makeDetail('task-b', 'Body B'))
    apiMocks.fetchTask.mockImplementation(async (id: string) =>
      id === 'task-a' ? makeDetail('task-a', 'Body A') : makeDetail('task-b', 'Body B')
    )
    apiMocks.addComment.mockReset()
    apiMocks.estimateTask.mockReset()
    apiMocks.patchTask.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('resets DescriptionSection and CommentComposer when switching tasks, and clears comment only on success', async () => {
    const columns = ['triage', 'ready']

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TaskDrawer columns={columns} id="task-a" onClose={vi.fn()} onOpen={vi.fn()} />
      </QueryClientProvider>
    )

    // Open description editor on Task A and type unsaved text.
    const en = KANBAN_LOCALES.en!
    const editLabel = String(en.editDescription)
    const commentPlaceholder = String(en.addComment)
    const commentBtn = String(en.comment)

    fireEvent.click(screen.getByRole('button', { name: new RegExp(`editDescription|${editLabel}`, 'i') }))
    const descArea = screen.getByDisplayValue('Body A')
    fireEvent.change(descArea, { target: { value: 'Unsaved Task A edit' } })

    // Type a comment on Task A and make addComment fail -> draft MUST be preserved!
    apiMocks.addComment.mockRejectedValueOnce(new Error('network error'))
    const commentBox = screen.getByPlaceholderText(new RegExp(`addComment|${commentPlaceholder}`, 'i'))
    fireEvent.change(commentBox, { target: { value: 'Important note for A' } })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^(?:comment|${commentBtn})$`, 'i') }))

    await waitFor(() => expect(apiMocks.addComment).toHaveBeenCalledWith('task-a', 'Important note for A'))
    expect(
      (screen.getByPlaceholderText(new RegExp(`addComment|${commentPlaceholder}`, 'i')) as HTMLTextAreaElement).value
    ).toBe('Important note for A')

    // Switch drawer to Task B: description editor must close/reset and comment box must be empty!
    rerender(
      <QueryClientProvider client={qc}>
        <TaskDrawer columns={columns} id="task-b" onClose={vi.fn()} onOpen={vi.fn()} />
      </QueryClientProvider>
    )

    expect(screen.queryByDisplayValue('Unsaved Task A edit')).toBeNull()
    expect(screen.getByText('Body B')).toBeTruthy()
    expect(
      (screen.getByPlaceholderText(new RegExp(`addComment|${commentPlaceholder}`, 'i')) as HTMLTextAreaElement).value
    ).toBe('')

    // On success, comment composer clears its draft.
    apiMocks.addComment.mockResolvedValueOnce({ ok: true })
    const commentBoxB = screen.getByPlaceholderText(new RegExp(`addComment|${commentPlaceholder}`, 'i'))
    fireEvent.change(commentBoxB, { target: { value: 'Note for B' } })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^(?:comment|${commentBtn})$`, 'i') }))

    await waitFor(() => expect(apiMocks.addComment).toHaveBeenCalledWith('task-b', 'Note for B'))
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText(new RegExp(`addComment|${commentPlaceholder}`, 'i')) as HTMLTextAreaElement).value
      ).toBe('')
    )
  })

  it('guards EstimateSection so a slow estimate for Task A never paints onto Task B', async () => {
    let resolveEstA!: (value: TaskEstimate) => void
    apiMocks.estimateTask.mockImplementationOnce(
      () =>
        new Promise<TaskEstimate>(resolve => {
          resolveEstA = resolve
        })
    )

    const columns = ['triage']

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TaskDrawer columns={columns} id="task-a" onClose={vi.fn()} onOpen={vi.fn()} />
      </QueryClientProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: /estimate/i }))
    await waitFor(() => expect(apiMocks.estimateTask).toHaveBeenCalledWith('task-a'))

    // Switch to Task B before Task A's slow LLM estimate finishes.
    rerender(
      <QueryClientProvider client={qc}>
        <TaskDrawer columns={columns} id="task-b" onClose={vi.fn()} onOpen={vi.fn()} />
      </QueryClientProvider>
    )

    await act(async () => {
      resolveEstA({ complexity: 'L', est_tokens: 99_000, ok: true, rationale: 'Task A only' })
      await Promise.resolve()
    })

    // Task A's estimate must NOT appear on Task B!
    expect(screen.queryByText(/Task A only/)).toBeNull()
    expect(screen.queryByText(/99k/i)).toBeNull()
  })
})
