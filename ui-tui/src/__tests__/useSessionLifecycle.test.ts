import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { submitPrompt } from '../app/submissionCore.js'
import { turnController } from '../app/turnController.js'
import { getTurnState, resetTurnState } from '../app/turnStore.js'
import { getUiState, patchUiState, resetUiState } from '../app/uiStore.js'
import {
  hydrateLiveSessionInflight,
  liveSessionInflightMessages,
  scheduleResumeScrollToBottom,
  signalFreshSessionBoundary,
  useSessionLifecycle,
  writeActiveSessionFile
} from '../app/useSessionLifecycle.js'
import type { GatewayClient } from '../gatewayClient.js'
import type { Msg } from '../types.js'

describe('fresh session boundary', () => {
  it('signals only when a live session is replaced by a different session', () => {
    const onFreshSessionStarted = vi.fn()

    expect(signalFreshSessionBoundary('old-session', 'new-session', onFreshSessionStarted)).toBe(true)
    expect(signalFreshSessionBoundary(null, 'first-session', onFreshSessionStarted)).toBe(false)
    expect(signalFreshSessionBoundary('same-session', 'same-session', onFreshSessionStarted)).toBe(false)
    expect(signalFreshSessionBoundary('old-session', null, onFreshSessionStarted)).toBe(false)
    expect(signalFreshSessionBoundary('old-session', 'new-session')).toBe(false)
    expect(onFreshSessionStarted).toHaveBeenCalledOnce()
    expect(onFreshSessionStarted).toHaveBeenCalledWith('new-session')
  })
})

describe('writeActiveSessionFile', () => {
  let dir = ''

  afterEach(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true })
      dir = ''
    }
  })

  it('writes the actual resumed session id for the shell exit summary', () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-tui-active-'))
    const path = join(dir, 'active.json')

    writeActiveSessionFile('actual_session', path)

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ session_id: 'actual_session' })
  })
})

describe('live session activation in-flight state', () => {
  beforeEach(() => {
    resetUiState()
    resetTurnState()
    turnController.fullReset()
    patchUiState({ streaming: true })
  })

  it('keeps the in-flight user prompt in history and hydrates partial assistant text', () => {
    const inflight = { assistant: 'partial answer', streaming: true, user: 'write a long answer' }

    expect(liveSessionInflightMessages(inflight)).toEqual([{ role: 'user', text: 'write a long answer' }])

    hydrateLiveSessionInflight(inflight)

    expect(turnController.bufRef).toBe('partial answer')
    expect(getTurnState().streaming).toBe('partial answer')
  })

  it('ignores empty in-flight payloads', () => {
    expect(liveSessionInflightMessages({ assistant: '', streaming: false, user: '   ' })).toEqual([])

    hydrateLiveSessionInflight({ assistant: '', streaming: false, user: '' })

    expect(turnController.bufRef).toBe('')
    expect(getTurnState().streaming).toBe('')
  })
})

describe('resume scroll settle', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('re-snaps while sticky and stops when the user scrolls away', () => {
    vi.useFakeTimers()
    let sticky = true
    let lastManualScrollAt = 0
    const scrollToBottom = vi.fn()

    const cancel = scheduleResumeScrollToBottom(
      {
        current: {
          getLastManualScrollAt: () => lastManualScrollAt,
          isSticky: () => sticky,
          scrollToBottom
        }
      } as any,
      [0, 80, 240]
    )

    vi.advanceTimersByTime(0)
    expect(scrollToBottom).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(80)
    expect(scrollToBottom).toHaveBeenCalledTimes(2)

    sticky = false
    lastManualScrollAt = Date.now() + 1
    vi.advanceTimersByTime(160)
    expect(scrollToBottom).toHaveBeenCalledTimes(2)

    cancel()
  })

  it('cancels pending resume snaps', () => {
    vi.useFakeTimers()
    const scrollToBottom = vi.fn()

    const cancel = scheduleResumeScrollToBottom(
      {
        current: {
          getLastManualScrollAt: () => 0,
          isSticky: () => true,
          scrollToBottom
        }
      } as any,
      [20]
    )

    cancel()
    vi.advanceTimersByTime(20)

    expect(scrollToBottom).not.toHaveBeenCalled()
  })

  it('keeps the immediate resume snap even before sticky state settles', () => {
    vi.useFakeTimers()
    let sticky = false
    const scrollToBottom = vi.fn()

    const cancel = scheduleResumeScrollToBottom(
      {
        current: {
          getLastManualScrollAt: () => 0,
          isSticky: () => sticky,
          scrollToBottom
        }
      } as any,
      [0, 80]
    )

    vi.advanceTimersByTime(0)
    expect(scrollToBottom).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(80)
    expect(scrollToBottom).toHaveBeenCalledTimes(1)

    sticky = true
    cancel()
  })
})

describe('activateLiveSession racing with submitPrompt preflight (R2-03)', () => {
  beforeEach(() => {
    resetUiState()
    resetTurnState()
    turnController.fullReset()
    patchUiState({ busy: false, sid: 'sess-A', status: 'ready' })
  })

  it('never forwards Session A prompt to Session B when activateLiveSession resolves before input.detect_drop', async () => {
    let resolveDrop: (v: unknown) => void = () => {}
    const dropPromise = new Promise(res => {
      resolveDrop = res
    })

    const rpcLog: Array<{ method: string; params: Record<string, unknown> | undefined }> = []

    const gw = {
      request: vi.fn((method: string, params?: Record<string, unknown>) => {
        rpcLog.push({ method, params })

        if (method === 'input.detect_drop') {
          return dropPromise
        }

        if (method === 'session.activate') {
          return Promise.resolve({
            info: { model: 'test', skills: {}, tools: {} },
            messages: [{ content: 'existing B message', role: 'assistant' }],
            running: false,
            session_id: 'sess-B',
            status: 'idle'
          })
        }

        return Promise.resolve({ status: 'streaming' })
      })
    } as unknown as GatewayClient

    let historyItems: Msg[] = []
    const notices: string[] = []
    const setHistoryItems = (next: Msg[] | ((prev: Msg[]) => Msg[])) => {
      historyItems = typeof next === 'function' ? next(historyItems) : next
    }
    const appendMessage = (msg: Msg) => {
      historyItems = [...historyItems, msg]
    }
    const sys = (text: string) => notices.push(text)

    let lifecycle: ReturnType<typeof useSessionLifecycle> | null = null

    function Harness() {
      lifecycle = useSessionLifecycle({
        colsRef: { current: 80 },
        composerActions: { setComposerTokens: vi.fn() } as any,
        gw,
        panel: vi.fn(),
        rpc: vi.fn(async () => null) as any,
        scrollRef: { current: null },
        setHistoryItems: setHistoryItems as any,
        setLastUserMsg: vi.fn() as any,
        setSessionStartedAt: vi.fn() as any,
        setStickyPrompt: vi.fn() as any,
        setVoiceProcessing: vi.fn() as any,
        setVoiceRecording: vi.fn() as any,
        sys
      })

      return null
    }

    const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const stderr = Object.assign(new PassThrough(), { isTTY: false })
    const instance = renderSync(React.createElement(Harness), {
      patchConsole: false,
      stderr: stderr as NodeJS.WriteStream,
      stdin: stdin as NodeJS.ReadStream,
      stdout: stdout as NodeJS.WriteStream
    })

    try {
      // 1. User submits in Session A; input.detect_drop(A) stays in flight.
      submitPrompt('only for session A', {
        appendMessage,
        enqueue: vi.fn(),
        expand: t => t,
        gw,
        setLastUserMsg: vi.fn(),
        sys
      })

      // 2. Before detect_drop returns, user activates Session B from Live Sessions.
      lifecycle!.activateLiveSession('sess-B')
      await Promise.resolve()
      await Promise.resolve()

      expect(getUiState().sid).toBe('sess-B')
      expect(getUiState().busy).toBe(false)

      // 3. Now stale input.detect_drop(A) resolves.
      resolveDrop({ matched: false })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      expect(rpcLog.map(entry => [entry.method, entry.params?.session_id])).toEqual([
        ['input.detect_drop', 'sess-A'],
        ['session.activate', 'sess-B']
      ])
      expect(historyItems.some(m => m.role === 'user' && m.text.includes('only for session A'))).toBe(false)
      expect(getUiState().sid).toBe('sess-B')
      expect(getUiState().busy).toBe(false)
      expect(getUiState().status).toBe('ready')
      expect(notices).toContain('submission cancelled: active session changed')
    } finally {
      instance.unmount()
    }
  })

  it('drops stale resumeById response when activateLiveSession supersedes it (B-06)', async () => {
    let resolveResume: (v: unknown) => void = () => {}
    const resumePromise = new Promise(res => {
      resolveResume = res
    })

    const closedSids: string[] = []

    const gw = {
      request: vi.fn((method: string, params?: Record<string, unknown>) => {
        if (method === 'session.resume') {
          return resumePromise
        }

        if (method === 'session.activate') {
          return Promise.resolve({
            info: { model: 'm-B', skills: {}, tools: {} },
            messages: [{ role: 'assistant', text: 'live B msg' }],
            running: false,
            session_id: 'sess-B',
            status: 'idle'
          })
        }

        return Promise.resolve({})
      })
    } as unknown as GatewayClient

    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'setup.status') {
        return { provider_configured: true }
      }

      if (method === 'session.close') {
        closedSids.push(String(params?.session_id ?? ''))
      }

      return {}
    }) as any

    let historyItems: Msg[] = []
    let lifecycle: ReturnType<typeof useSessionLifecycle> | null = null

    function Harness() {
      lifecycle = useSessionLifecycle({
        colsRef: { current: 80 },
        composerActions: { setComposerTokens: vi.fn() } as any,
        gw,
        panel: vi.fn(),
        rpc,
        scrollRef: { current: null },
        setHistoryItems: (next => {
          historyItems = typeof next === 'function' ? next(historyItems) : next
        }) as any,
        setLastUserMsg: vi.fn() as any,
        setSessionStartedAt: vi.fn() as any,
        setStickyPrompt: vi.fn() as any,
        setVoiceProcessing: vi.fn() as any,
        setVoiceRecording: vi.fn() as any,
        sys: vi.fn()
      })

      return null
    }

    const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const stderr = Object.assign(new PassThrough(), { isTTY: false })
    const instance = renderSync(React.createElement(Harness), {
      patchConsole: false,
      stderr: stderr as NodeJS.WriteStream,
      stdin: stdin as NodeJS.ReadStream,
      stdout: stdout as NodeJS.WriteStream
    })

    try {
      // 1. Start slow resume of Session Old.
      lifecycle!.resumeById('sess-old')
      await Promise.resolve()
      await Promise.resolve()

      // 2. Before session.resume resolves, activate Session B.
      lifecycle!.activateLiveSession('sess-B')
      await Promise.resolve()
      await Promise.resolve()
      expect(getUiState().sid).toBe('sess-B')

      // 3. Now stale session.resume resolves — must NOT overwrite B or close previousSid.
      resolveResume({
        info: { model: 'm-old', skills: {}, tools: {} },
        messages: [{ role: 'assistant', text: 'stale old msg' }],
        running: false,
        session_id: 'sess-old',
        status: 'idle'
      })
      await Promise.resolve()
      await Promise.resolve()

      expect(getUiState().sid).toBe('sess-B')
      expect(historyItems.some(m => m.text.includes('live B msg'))).toBe(true)
      expect(historyItems.some(m => m.text.includes('stale old msg'))).toBe(false)
      expect(closedSids).toEqual([])
    } finally {
      instance.unmount()
    }
  })

  it('drops stale startNewSession response when activateLiveSession supersedes it (B-06)', async () => {
    let resolveCreate: (v: unknown) => void = () => {}
    const createPromise = new Promise(res => {
      resolveCreate = res
    })

    const gw = {
      request: vi.fn((method: string) => {
        if (method === 'session.activate') {
          return Promise.resolve({
            info: { model: 'm-B', skills: {}, tools: {} },
            messages: [{ role: 'assistant', text: 'live B msg' }],
            running: false,
            session_id: 'sess-B',
            status: 'idle'
          })
        }

        return Promise.resolve({})
      })
    } as unknown as GatewayClient

    const rpc = vi.fn(async (method: string) => {
      if (method === 'setup.status') {
        return { provider_configured: true }
      }

      if (method === 'session.create') {
        return createPromise
      }

      return {}
    }) as any

    let lifecycle: ReturnType<typeof useSessionLifecycle> | null = null

    function Harness() {
      lifecycle = useSessionLifecycle({
        colsRef: { current: 80 },
        composerActions: { setComposerTokens: vi.fn() } as any,
        gw,
        panel: vi.fn(),
        rpc,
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

    const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const stderr = Object.assign(new PassThrough(), { isTTY: false })
    const instance = renderSync(React.createElement(Harness), {
      patchConsole: false,
      stderr: stderr as NodeJS.WriteStream,
      stdin: stdin as NodeJS.ReadStream,
      stdout: stdout as NodeJS.WriteStream
    })

    try {
      const pendingNew = lifecycle!.newLiveSession()
      await Promise.resolve()
      await Promise.resolve()

      lifecycle!.activateLiveSession('sess-B')
      await Promise.resolve()
      await Promise.resolve()
      expect(getUiState().sid).toBe('sess-B')

      resolveCreate({ info: { model: 'm-new', skills: {}, tools: {} }, session_id: 'sess-new' })
      await expect(pendingNew).resolves.toBeNull()
      expect(getUiState().sid).toBe('sess-B')
    } finally {
      instance.unmount()
    }
  })
})
