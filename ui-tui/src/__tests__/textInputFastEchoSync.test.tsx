import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React, { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GatewayClient } from '../gatewayClient.js'
import { useComposerState } from '../app/useComposerState.js'
import { useInputHandlers } from '../app/useInputHandlers.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { resetOverlayState } from '../app/overlayStore.js'
import { TextInput } from '../components/textInput.js'
import { DEFAULT_VOICE_RECORD_KEY } from '../lib/platform.js'

const SAVED_ENV_KEYS = ['TMUX', 'TERM', 'TERM_PROGRAM', 'TERMUX_VERSION', 'WT_SESSION'] as const

function makeTtyStreams() {
  const chunks: string[] = []
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  stdout.on('data', chunk => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
  })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  stderr.on('data', () => {})
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    ref: () => {},
    setRawMode: () => {},
    unref: () => {}
  })

  return { chunks, stderr, stdin, stdout }
}

const flushInput = async () => {
  await Promise.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
  await new Promise<void>(resolve => setImmediate(resolve))
}

describe('TextInput fast-echo deferred sync & Ctrl+C race (TUI-02)', () => {
  const savedEnv: Record<string, string | undefined> = {}
  let savedStdoutIsTty: PropertyDescriptor | undefined
  let stdoutWriteSpy: ReturnType<typeof vi.spyOn> | undefined

  beforeEach(() => {
    for (const k of SAVED_ENV_KEYS) {
      savedEnv[k] = process.env[k]
    }
    delete process.env.TMUX
    delete process.env.TERM_PROGRAM
    delete process.env.TERMUX_VERSION
    process.env.TERM = 'xterm-256color'
    process.env.WT_SESSION = '1'

    savedStdoutIsTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
    stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    resetUiState()
    resetOverlayState()
  })

  afterEach(() => {
    vi.useRealTimers()
    stdoutWriteSpy?.mockRestore()
    stdoutWriteSpy = undefined
    if (savedStdoutIsTty) {
      Object.defineProperty(process.stdout, 'isTTY', savedStdoutIsTty)
    } else {
      delete (process.stdout as { isTTY?: boolean }).isTTY
    }
    for (const k of SAVED_ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = savedEnv[k]
      }
    }
    resetUiState()
    resetOverlayState()
  })

  it('does not flash back to stale parent value during the 16ms fast-echo pending window on local rerender', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const streams = makeTtyStreams()
    let setTickRef!: React.Dispatch<React.SetStateAction<number>>
    const latest = { val: '' }

    function Harness() {
      const [val, setVal] = useState('')
      const [tick, setTick] = useState(0)
      setTickRef = setTick
      latest.val = val

      return (
        <>
          <TextInput columns={80} onChange={setVal} value={val} />
          {tick > 0 ? null : null}
        </>
      )
    }

    const instance = renderSync(<Harness />, {
      exitOnCtrlC: false,
      patchConsole: false,
      stderr: streams.stderr as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      stdout: streams.stdout as unknown as NodeJS.WriteStream
    })

    try {
      await flushInput()

      // First char at empty input commits synchronously (canFastAppendShape rejects empty string)
      streams.stdin.write('h')
      await flushInput()
      expect(latest.val).toBe('h')

      // Second char takes fast-echo (syncParent = false, 16ms deferred parent sync)
      streams.stdin.write('i')
      await flushInput()
      expect(latest.val).toBe('h')

      // Trigger an unrelated re-render BEFORE the 16ms timer fires
      streams.chunks.length = 0
      setTickRef(t => t + 1)
      await flushInput()

      // Rendered output during the pending window must show "hi", never flashing back to "h"
      const output = streams.chunks.join('')
      expect(output).toContain('hi')

      // Once 16ms elapses, parent receives "hi"
      await vi.advanceTimersByTimeAsync(20)
      expect(latest.val).toBe('hi')
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('cancels pending fast-echo timer when parent externally updates value inside the 16ms window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const streams = makeTtyStreams()
    const onChangeCalls: string[] = []
    let setValRef!: React.Dispatch<React.SetStateAction<string>>
    const latest = { val: '' }

    function Harness() {
      const [val, setVal] = useState('')
      setValRef = setVal
      latest.val = val

      return (
        <TextInput
          columns={80}
          onChange={next => {
            onChangeCalls.push(next)
            setVal(next)
          }}
          value={val}
        />
      )
    }

    const instance = renderSync(<Harness />, {
      exitOnCtrlC: false,
      patchConsole: false,
      stderr: streams.stderr as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      stdout: streams.stdout as unknown as NodeJS.WriteStream
    })

    try {
      await flushInput()

      streams.stdin.write('h')
      await flushInput()
      expect(latest.val).toBe('h')

      // Type 'i' -> enters 16ms fast-echo pending window
      streams.stdin.write('i')
      await flushInput()
      expect(latest.val).toBe('h')

      // Parent externally replaces value (e.g. history browse or clear) within 16ms
      setValRef('CLEARED_OR_HISTORY')
      await flushInput()
      expect(latest.val).toBe('CLEARED_OR_HISTORY')

      // Advance well past the 16ms fast-echo timer: stale "hi" must NEVER overwrite parent state
      await vi.advanceTimersByTimeAsync(60)
      expect(latest.val).toBe('CLEARED_OR_HISTORY')
      expect(onChangeCalls).toEqual(['h'])
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('clears fast-echo draft on Ctrl+C inside the 16ms window without exiting or ghost-writing back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const streams = makeTtyStreams()
    const die = vi.fn()
    const sys = vi.fn()
    const publishLocalEvent = vi.fn()
    const gw = {
      publishLocalEvent,
      request: vi.fn().mockResolvedValue({})
    } as unknown as GatewayClient

    let latestInput = ''

    function AppHarness() {
      const submitRef = useRef((_v: string) => {})
      const composer = useComposerState({ gw, submitRef, sys })
      latestInput = composer.state.input

      useInputHandlers({
        actions: {
          answerClarify: vi.fn(),
          appendMessage: vi.fn(),
          die,
          dispatchSubmission: vi.fn(),
          guardBusySessionSwitch: () => false,
          newSession: vi.fn(),
          sys
        },
        composer,
        gateway: { gw, rpc: vi.fn().mockResolvedValue(null) },
        terminal: {
          hasSelection: false,
          scrollRef: { current: null },
          scrollWithSelection: vi.fn(),
          selection: {
            captureScrolledRows: vi.fn(),
            clearSelection: vi.fn(),
            copySelection: vi.fn().mockResolvedValue(''),
            copySelectionNoClear: vi.fn().mockResolvedValue(''),
            getState: vi.fn(),
            shiftAnchor: vi.fn(),
            shiftSelection: vi.fn(),
            version: () => 0
          },
          stdout: streams.stdout as unknown as NodeJS.WriteStream
        },
        voice: {
          enabled: false,
          recordKey: DEFAULT_VOICE_RECORD_KEY,
          recording: false,
          setProcessing: vi.fn(),
          setRecording: vi.fn(),
          setVoiceEnabled: vi.fn(),
          setVoiceTts: vi.fn()
        },
        wheelStep: 3
      })

      const liveControlProp =
        'liveInputRef' in composer.refs
          ? { liveControlRef: (composer.refs as unknown as Record<string, unknown>).liveInputRef }
          : {}

      return (
        <TextInput
          columns={80}
          onChange={composer.actions.setInput}
          value={composer.state.input}
          {...(liveControlProp as Record<string, unknown>)}
        />
      )
    }

    patchUiState({ busy: false, sid: 'sess-1', status: 'ready' })

    const instance = renderSync(<AppHarness />, {
      exitOnCtrlC: false,
      patchConsole: false,
      stderr: streams.stderr as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      stdout: streams.stdout as unknown as NodeJS.WriteStream
    })

    try {
      await flushInput()

      // Seed one character so parent state is 'a' and next char uses fast-echo,
      // then test both: fast-echo from empty-ish state or clearing 'a' + typing fast-echo.
      // Specifically: type 'a' (commits 'a'), then fast-echo 'b' -> Ctrl+C inside 16ms.
      // Even sharper: if parent clears via setInput('')? Wait — fast-echo requires non-empty value,
      // OR after typing 'a' + 'b', fast-echo pending draft is 'ab' while state.input is 'a'.
      // Also test fast-echo after parent input was cleared? Let's test 'a' then 'b' then Ctrl+C within 16ms:
      // Ctrl+C must clear both state.input AND the pending 'ab' fast-echo timer!
      streams.stdin.write('a')
      await flushInput()
      expect(latestInput).toBe('a')

      streams.stdin.write('b')
      await flushInput()
      expect(latestInput).toBe('a')

      // Press Ctrl+C while 'b' is still pending in the 16ms fast-echo window
      streams.stdin.write('\x03')
      await flushInput()

      expect(die).not.toHaveBeenCalled()
      expect(publishLocalEvent).not.toHaveBeenCalled()
      expect(latestInput).toBe('')

      // Advance past 16ms: 'ab' must NOT ghost-write back after Ctrl+C cleared it
      await vi.advanceTimersByTimeAsync(40)
      expect(latestInput).toBe('')
      expect(die).not.toHaveBeenCalled()

      // Now input is genuinely empty: pressing Ctrl+C again exits as expected
      streams.stdin.write('\x03')
      await flushInput()
      expect(die).toHaveBeenCalledTimes(1)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('pushes full fast-echo draft to history and clears it on Double-Esc inside the 16ms window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const streams = makeTtyStreams()
    const die = vi.fn()
    const sys = vi.fn()
    const gw = {
      publishLocalEvent: vi.fn(),
      request: vi.fn().mockResolvedValue({})
    } as unknown as GatewayClient

    let latestInput = ''
    let historySnapshot: string[] = []

    function AppHarness() {
      const submitRef = useRef((_v: string) => {})
      const composer = useComposerState({ gw, submitRef, sys })
      latestInput = composer.state.input
      historySnapshot = composer.refs.historyRef.current

      useInputHandlers({
        actions: {
          answerClarify: vi.fn(),
          appendMessage: vi.fn(),
          die,
          dispatchSubmission: vi.fn(),
          guardBusySessionSwitch: () => false,
          newSession: vi.fn(),
          sys
        },
        composer,
        gateway: { gw, rpc: vi.fn().mockResolvedValue(null) },
        terminal: {
          hasSelection: false,
          scrollRef: { current: null },
          scrollWithSelection: vi.fn(),
          selection: {
            captureScrolledRows: vi.fn(),
            clearSelection: vi.fn(),
            copySelection: vi.fn().mockResolvedValue(''),
            copySelectionNoClear: vi.fn().mockResolvedValue(''),
            getState: vi.fn(),
            shiftAnchor: vi.fn(),
            shiftSelection: vi.fn(),
            version: () => 0
          },
          stdout: streams.stdout as unknown as NodeJS.WriteStream
        },
        voice: {
          enabled: false,
          recordKey: DEFAULT_VOICE_RECORD_KEY,
          recording: false,
          setProcessing: vi.fn(),
          setRecording: vi.fn(),
          setVoiceEnabled: vi.fn(),
          setVoiceTts: vi.fn()
        },
        wheelStep: 3
      })

      const liveControlProp =
        'liveInputRef' in composer.refs
          ? { liveControlRef: (composer.refs as unknown as Record<string, unknown>).liveInputRef }
          : {}

      return (
        <TextInput
          columns={80}
          onChange={composer.actions.setInput}
          value={composer.state.input}
          {...(liveControlProp as Record<string, unknown>)}
        />
      )
    }

    patchUiState({ busy: false, sid: 'sess-1', status: 'ready' })

    const instance = renderSync(<AppHarness />, {
      exitOnCtrlC: false,
      patchConsole: false,
      stderr: streams.stderr as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      stdout: streams.stdout as unknown as NodeJS.WriteStream
    })

    try {
      await flushInput()

      // 'a' commits synchronously to parent state; 'b' enters the 16ms fast-echo pending window
      streams.stdin.write('a')
      await flushInput()
      expect(latestInput).toBe('a')

      streams.stdin.write('b')
      await flushInput()
      expect(latestInput).toBe('a')

      // Trigger Double-Esc synchronously via Kitty CSI-u Escape inside the 16ms fast-echo window
      streams.stdin.write('\x1b[27u')
      await flushInput()
      streams.stdin.write('\x1b[27u')
      await flushInput()

      expect(historySnapshot).toContain('ab')
      expect(latestInput).toBe('')
      expect(die).not.toHaveBeenCalled()

      // Advance past 16ms: pending fast-echo draft 'ab' must NOT ghost-write back
      await vi.advanceTimersByTimeAsync(40)
      expect(latestInput).toBe('')
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})
