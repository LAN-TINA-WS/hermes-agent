import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { readTextPreview, writeDesktopFileText } = vi.hoisted(() => ({
  readTextPreview: vi.fn(),
  writeDesktopFileText: vi.fn()
}))

vi.mock('@/lib/desktop-fs', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/desktop-fs')>()

  return {
    ...actual,
    desktopFileDiff: vi.fn(async () => ''),
    desktopGitRoot: vi.fn(async () => null),
    readDesktopFileText: readTextPreview,
    writeDesktopFileText
  }
})

vi.mock('@/components/chat/code-editor', () => ({
  CodeEditor: ({
    initialValue,
    onChange
  }: {
    filePath: string
    initialValue: string
    onCancel: () => void
    onChange: (value: string) => void
    onSave: () => void
  }) => (
    <textarea
      aria-label="mock-code-editor"
      defaultValue={initialValue}
      onChange={e => onChange(e.target.value)}
    />
  )
}))

import type { PreviewTarget } from '@/store/preview'

import { LocalFilePreview } from './preview-file'

const fileTarget: PreviewTarget = {
  kind: 'file',
  label: 'notes.txt',
  language: 'text',
  path: '/repo/notes.txt',
  previewKind: 'text',
  source: '/repo/notes.txt',
  url: 'file:///repo/notes.txt'
}

describe('LocalFilePreview (P0-3 & P2-16)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.hermesDesktop = {
      readFileText: readTextPreview
    } as never
    readTextPreview.mockResolvedValue({
      binary: false,
      byteSize: 12,
      language: 'text',
      text: 'initial text',
      truncated: false
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('keeps CodeEditor open with unsaved edits and sets conflict banner when reloadKey bumps while dirty', async () => {
    const { rerender } = render(<LocalFilePreview reloadKey={0} target={fileTarget} />)

    const editButton = await screen.findByRole('button', { name: /edit/i })
    fireEvent.click(editButton)

    const editor = await screen.findByLabelText('mock-code-editor')
    fireEvent.change(editor, { target: { value: 'unsaved local edit' } })

    readTextPreview.mockResolvedValueOnce({
      binary: false,
      byteSize: 16,
      language: 'text',
      text: 'external change!',
      truncated: false
    })

    await act(async () => {
      rerender(<LocalFilePreview reloadKey={1} target={fileTarget} />)
    })

    // Editor stays open and keeps the user's draft intact while surfacing conflict.
    const stillOpen = screen.getByLabelText('mock-code-editor') as HTMLTextAreaElement
    expect(stillOpen.value).toBe('unsaved local edit')
    expect(screen.getByRole('button', { name: /overwrite/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /discard/i })).toBeTruthy()
  })

  it('resets forcePreview when filePath changes (P2-16)', async () => {
    const largeTarget: PreviewTarget = {
      ...fileTarget,
      binary: true,
      label: 'bin1.dat',
      path: '/repo/bin1.dat',
      url: 'file:///repo/bin1.dat'
    }
    const nextLargeTarget: PreviewTarget = {
      ...fileTarget,
      binary: true,
      label: 'bin2.dat',
      path: '/repo/bin2.dat',
      url: 'file:///repo/bin2.dat'
    }

    const { rerender } = render(<LocalFilePreview reloadKey={0} target={largeTarget} />)

    const forceBtn = await screen.findByRole('button', { name: /preview anyway/i })
    fireEvent.click(forceBtn)

    await waitFor(() => {
      expect(readTextPreview).toHaveBeenCalledWith('/repo/bin1.dat')
    })

    readTextPreview.mockClear()
    await act(async () => {
      rerender(<LocalFilePreview reloadKey={0} target={nextLargeTarget} />)
    })

    // Switching files must re-arm the binary/large-file guard rather than
    // carrying `forcePreview = true` over to the next file.
    expect(await screen.findByRole('button', { name: /preview anyway/i })).toBeTruthy()
    expect(readTextPreview).not.toHaveBeenCalled()
  })
})
