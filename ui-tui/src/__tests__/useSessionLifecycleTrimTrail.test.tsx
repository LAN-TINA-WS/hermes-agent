import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetTurnState } from '../app/turnStore.js'
import { resetUiState } from '../app/uiStore.js'
import { useSessionLifecycle } from '../app/useSessionLifecycle.js'
import type { GatewayClient } from '../gatewayClient.js'
import type { Msg } from '../types.js'

function mountLifecycle() {
  let lifecycle: ReturnType<typeof useSessionLifecycle> | null = null

  function Harness() {
    lifecycle = useSessionLifecycle({
      colsRef: { current: 80 },
      composerActions: { setComposerTokens: vi.fn() } as any,
      gw: { request: vi.fn().mockResolvedValue({}) } as unknown as GatewayClient,
      panel: vi.fn(),
      rpc: vi.fn().mockResolvedValue({}) as any,
      scrollRef: { current: null },
      setHistoryItems: vi.fn() as any,
      setLastUserMsg: vi.fn() as any,
      setSessionStartedAt: vi.fn() as any,
      setStickyPrompt: vi.fn() as any,
      setVoiceProcessing: vi.fn() as any,
      setVoiceRecording: vi.fn() as any,
      sys: vi.fn()
    })

    return null
  }

  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  const instance = renderSync(React.createElement(Harness), {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  return {
    instance,
    lifecycle: lifecycle!
  }
}

describe('useSessionLifecycle trimLastExchange / trimTail (TUI-04)', () => {
  beforeEach(() => {
    resetUiState()
    resetTurnState()
  })

  afterEach(() => {
    resetUiState()
    resetTurnState()
  })

  it('removes trailing assistant, trail (role: system, kind: trail), and user messages', () => {
    const { instance, lifecycle } = mountLifecycle()

    try {
      const history: Msg[] = [
        { role: 'user', text: 'turn 1' },
        { role: 'assistant', text: 'answer 1' },
        { role: 'user', text: 'turn 2' },
        { kind: 'trail', role: 'system', text: 'read_file src/app.ts' },
        { role: 'assistant', text: 'answer 2' }
      ]

      const trimmed = lifecycle.trimLastExchange(history)

      expect(trimmed).toEqual([
        { role: 'user', text: 'turn 1' },
        { role: 'assistant', text: 'answer 1' }
      ])
      // Input array must remain untouched (pure trim)
      expect(history).toHaveLength(5)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('removes multiple consecutive tool and trail items from the latest exchange', () => {
    const { instance, lifecycle } = mountLifecycle()

    try {
      const history: Msg[] = [
        { role: 'user', text: 'turn 1' },
        { role: 'assistant', text: 'answer 1' },
        { role: 'user', text: 'turn 2' },
        { kind: 'trail', role: 'system', text: 'thinking...' },
        { role: 'tool', text: 'tool output 1' },
        { kind: 'trail', role: 'system', text: 'execute_code' },
        { role: 'tool', text: 'tool output 2' },
        { role: 'assistant', text: 'answer 2' }
      ]

      expect(lifecycle.trimLastExchange(history)).toEqual([
        { role: 'user', text: 'turn 1' },
        { role: 'assistant', text: 'answer 1' }
      ])
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('handles plain text exchange, trail-only interrupted turn, and trailing user-only turn', () => {
    const { instance, lifecycle } = mountLifecycle()

    try {
      // Single plain exchange -> empty
      expect(
        lifecycle.trimLastExchange([
          { role: 'user', text: 'hello' },
          { role: 'assistant', text: 'hi' }
        ])
      ).toEqual([])

      // Interrupted turn with trail and no final assistant reply yet
      expect(
        lifecycle.trimLastExchange([
          { role: 'user', text: 'u1' },
          { role: 'assistant', text: 'a1' },
          { role: 'user', text: 'u2' },
          { kind: 'trail', role: 'system', text: 'in-progress trail' }
        ])
      ).toEqual([
        { role: 'user', text: 'u1' },
        { role: 'assistant', text: 'a1' }
      ])

      // User-only trailing turn
      expect(
        lifecycle.trimLastExchange([
          { role: 'user', text: 'u1' },
          { role: 'assistant', text: 'a1' },
          { role: 'user', text: 'u2' }
        ])
      ).toEqual([
        { role: 'user', text: 'u1' },
        { role: 'assistant', text: 'a1' }
      ])
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('preserves non-trail role: system notices (e.g. compression/event banners) before the trimmed turn', () => {
    const { instance, lifecycle } = mountLifecycle()

    try {
      const notice: Msg = { kind: 'event', role: 'system', text: 'context compressed' }
      const plainSys: Msg = { role: 'system', text: 'session resumed' }
      const history: Msg[] = [
        plainSys,
        notice,
        { role: 'user', text: 'turn 2' },
        { kind: 'trail', role: 'system', text: 'tool trail' },
        { role: 'assistant', text: 'answer 2' }
      ]

      expect(lifecycle.trimLastExchange(history)).toEqual([plainSys, notice])

      // Also if a non-trail system message sits at the very tail, it must NOT be popped
      expect(lifecycle.trimLastExchange([{ role: 'user', text: 'u1' }, notice])).toEqual([
        { role: 'user', text: 'u1' },
        notice
      ])
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})
