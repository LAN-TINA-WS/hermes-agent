import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React, { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { InputEvent } from '../../packages/hermes-ink/src/ink/events/input-event.js'
import { INITIAL_STATE, type ParsedKey, parseMultipleKeypresses } from '../../packages/hermes-ink/src/ink/parse-keypress.js'
import { TextInput } from '../components/textInput.js'

function parseSingleKey(sequence: string): ParsedKey {
  const [items] = parseMultipleKeypresses({ ...INITIAL_STATE }, sequence)
  expect(items).toHaveLength(1)
  const item = items[0]
  expect(item?.kind).toBe('key')

  return item as ParsedKey
}

function makeTtyStreams() {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  stdout.on('data', () => {})
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  stderr.on('data', () => {})
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    ref: () => {},
    setRawMode: () => {},
    unref: () => {}
  })

  return { stderr, stdin, stdout }
}

describe('InputEvent special key sanitization (TUI-01)', () => {
  it('produces empty input for Kitty CSI-u modified Backspace and preserves modifiers', () => {
    const shiftBs = new InputEvent(parseSingleKey('\x1b[127;2u'))
    expect(shiftBs.input).toBe('')
    expect(shiftBs.key.backspace).toBe(true)
    expect(shiftBs.key.shift).toBe(true)
    expect(shiftBs.key.ctrl).toBe(false)

    const altBs = new InputEvent(parseSingleKey('\x1b[127;3u'))
    expect(altBs.input).toBe('')
    expect(altBs.key.backspace).toBe(true)
    expect(altBs.key.meta).toBe(true)

    const superBs = new InputEvent(parseSingleKey('\x1b[127;9u'))
    expect(superBs.input).toBe('')
    expect(superBs.key.backspace).toBe(true)
    expect(superBs.key.super).toBe(true)
  })

  it('produces empty input for xterm modifyOtherKeys Backspace and Tab combinations', () => {
    const shiftBsMok = new InputEvent(parseSingleKey('\x1b[27;2;127~'))
    expect(shiftBsMok.input).toBe('')
    expect(shiftBsMok.key.backspace).toBe(true)
    expect(shiftBsMok.key.shift).toBe(true)

    const altBsMok = new InputEvent(parseSingleKey('\x1b[27;3;127~'))
    expect(altBsMok.input).toBe('')
    expect(altBsMok.key.backspace).toBe(true)
    expect(altBsMok.key.meta).toBe(true)

    const shiftTabCsiU = new InputEvent(parseSingleKey('\x1b[9;2u'))
    expect(shiftTabCsiU.input).toBe('')
    expect(shiftTabCsiU.key.tab).toBe(true)
    expect(shiftTabCsiU.key.shift).toBe(true)

    const shiftTabMok = new InputEvent(parseSingleKey('\x1b[27;2;9~'))
    expect(shiftTabMok.input).toBe('')
    expect(shiftTabMok.key.tab).toBe(true)
    expect(shiftTabMok.key.shift).toBe(true)
  })

  it('produces empty input for CSI-u / modifyOtherKeys non-alphanumeric navigation and editing keys', () => {
    const specialNames: Array<{ keyFlag?: keyof InputEvent['key']; name: string }> = [
      { keyFlag: 'delete', name: 'delete' },
      { keyFlag: 'home', name: 'home' },
      { keyFlag: 'end', name: 'end' },
      { keyFlag: 'pageUp', name: 'pageup' },
      { keyFlag: 'pageDown', name: 'pagedown' },
      { keyFlag: 'upArrow', name: 'up' },
      { keyFlag: 'downArrow', name: 'down' },
      { keyFlag: 'leftArrow', name: 'left' },
      { keyFlag: 'rightArrow', name: 'right' },
      { keyFlag: 'return', name: 'return' },
      { keyFlag: 'escape', name: 'escape' }
    ]

    for (const { keyFlag, name } of specialNames) {
      const ev = new InputEvent({
        ctrl: false,
        fn: false,
        isPasted: false,
        kind: 'key',
        meta: false,
        name,
        option: false,
        raw: '\x1b[999;2u',
        sequence: '\x1b[999;2u',
        shift: true,
        super: false
      })

      expect(ev.input).toBe('')

      if (keyFlag) {
        expect(ev.key[keyFlag]).toBe(true)
      }
    }
  })

  it('preserves printable single-character and space inputs for CSI-u and modifyOtherKeys', () => {
    const altBCsiU = new InputEvent(parseSingleKey('\x1b[98;3u'))
    expect(altBCsiU.input).toBe('b')
    expect(altBCsiU.key.meta).toBe(true)

    const altBMok = new InputEvent(parseSingleKey('\x1b[27;3;98~'))
    expect(altBMok.input).toBe('b')
    expect(altBMok.key.meta).toBe(true)

    const shiftSpace = new InputEvent(parseSingleKey('\x1b[32;2u'))
    expect(shiftSpace.input).toBe(' ')
    expect(shiftSpace.key.shift).toBe(true)

    const ctrlSpace = new InputEvent({
      ctrl: true,
      fn: false,
      isPasted: false,
      kind: 'key',
      meta: false,
      name: 'space',
      option: false,
      raw: '\x00',
      sequence: '\x00',
      shift: false,
      super: false
    })
    expect(ctrlSpace.input).toBe(' ')
    expect(ctrlSpace.key.ctrl).toBe(true)
  })

  it('does not insert literal "backspace" or "tab" into TextInput at cursor = 0', async () => {
    const streams = makeTtyStreams()
    const onChangeSpy = vi.fn()
    const latest = { value: '' }

    function Harness() {
      const [val, setVal] = useState('')
      latest.value = val

      return React.createElement(TextInput, {
        onChange: (next: string) => {
          onChangeSpy(next)
          setVal(next)
        },
        value: val
      })
    }

    const instance = renderSync(React.createElement(Harness), {
      exitOnCtrlC: false,
      patchConsole: false,
      stderr: streams.stderr as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      stdout: streams.stdout as unknown as NodeJS.WriteStream
    })

    try {
      streams.stdin.write('\x1b[127;2u')
      streams.stdin.write('\x1b[127;3u')
      streams.stdin.write('\x1b[27;2;127~')
      streams.stdin.write('\x1b[9;2u')

      await new Promise(resolve => setTimeout(resolve, 40))

      expect(latest.value).toBe('')
      expect(onChangeSpy).not.toHaveBeenCalled()

      // Sanity check: ordinary printable typing still works in the same session.
      streams.stdin.write('a')
      await vi.waitFor(() => expect(latest.value).toBe('a'))
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})
