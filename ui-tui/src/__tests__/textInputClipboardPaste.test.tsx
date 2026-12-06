import { PassThrough } from 'node:stream'

import type { InputEvent, Key } from '@hermes/ink'
import { renderSync } from '@hermes/ink'
import React, { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { inputHarness, readClipboardMock } = vi.hoisted(() => ({
  inputHarness: {
    handler: undefined as undefined | ((inp: string, key: Key, event: InputEvent) => void)
  },
  readClipboardMock: vi.fn<() => Promise<string | null>>()
}))

vi.mock('@hermes/ink', async importOriginal => {
  const mod = (await importOriginal()) as Record<string, unknown>

  return {
    ...mod,
    useInput: (handler: (inp: string, key: Key, event: InputEvent) => void) => {
      inputHarness.handler = handler
    }
  }
})

vi.mock('../lib/clipboard.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/clipboard.js')>()

  return {
    ...actual,
    readClipboardText: readClipboardMock
  }
})

import { type PasteEvent, TextInput } from '../components/textInput.js'

const emptyKey = (overrides: Partial<Key> = {}): Key =>
  ({
    backspace: false,
    ctrl: false,
    delete: false,
    downArrow: false,
    end: false,
    escape: false,
    home: false,
    leftArrow: false,
    meta: false,
    pageDown: false,
    pageUp: false,
    return: false,
    rightArrow: false,
    shift: false,
    tab: false,
    upArrow: false,
    ...overrides
  }) as Key

const makeEvent = (raw: string, isPasted = false): InputEvent =>
  ({ keypress: { isPasted, raw, sequence: raw } }) as unknown as InputEvent

function makeStreams() {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  stdout.on('data', () => {})

  return { stderr, stdin, stdout }
}

describe('TextInput cross-platform Ctrl+V & async multiline paste fallback (B-03 / B-07)', () => {
  afterEach(() => {
    inputHarness.handler = undefined
    readClipboardMock.mockReset()
  })

  it('pastes from readClipboardText() on Ctrl+V without onPaste on non-macOS (B-03)', async () => {
    readClipboardMock.mockResolvedValue('secret-token-123')
    const streams = makeStreams()
    const latest = { value: '' }

    function Harness() {
      const [val, setVal] = useState('')
      latest.value = val

      return <TextInput mask="*" onChange={setVal} value={val} />
    }

    const instance = renderSync(<Harness />, {
      patchConsole: false,
      stderr: streams.stderr as NodeJS.WriteStream,
      stdin: streams.stdin as NodeJS.ReadStream,
      stdout: streams.stdout as NodeJS.WriteStream
    })

    try {
      expect(inputHarness.handler).toBeTypeOf('function')
      inputHarness.handler!('v', emptyKey({ ctrl: true }), makeEvent('\x16'))

      await vi.waitFor(() => expect(readClipboardMock).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(latest.value).toBe('secret-token-123'))
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('preserves multiline/tabbed bracketed paste via fallback when user types concurrently (B-07)', async () => {
    let resolvePaste: ((v: { cursor: number; value: string } | null) => void) | null = null
    const onPaste = vi.fn(
      (_e: PasteEvent) =>
        new Promise<{ cursor: number; value: string } | null>(res => {
          resolvePaste = res
        })
    )

    const streams = makeStreams()
    const latest = { value: '' }

    function Harness() {
      const [val, setVal] = useState('')
      latest.value = val

      return <TextInput onChange={setVal} onPaste={onPaste} value={val} />
    }

    const instance = renderSync(<Harness />, {
      patchConsole: false,
      stderr: streams.stderr as NodeJS.WriteStream,
      stdin: streams.stdin as NodeJS.ReadStream,
      stdout: streams.stdout as NodeJS.WriteStream
    })

    try {
      expect(inputHarness.handler).toBeTypeOf('function')

      // Bracketed paste containing both newline and tab starts async onPaste.
      inputHarness.handler!('line1\n\tline2', emptyKey(), makeEvent('line1\n\tline2', true))
      expect(onPaste).toHaveBeenCalledTimes(1)

      // User types while async paste is in flight, bumping editVersionRef.
      inputHarness.handler!('X', emptyKey(), makeEvent('X'))
      await vi.waitFor(() => expect(latest.value).toBe('X'))

      // Now the async paste resolves -> fallback inserts multiline+tabbed text rather than dropping it.
      resolvePaste?.({ cursor: 12, value: 'line1\n\tline2' })
      await vi.waitFor(() => expect(latest.value).toBe('Xline1\n\tline2'))
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})
