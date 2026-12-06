import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React, { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { patchTurnState, resetTurnState } from '../app/turnStore.js'
import { getUiState, patchUiState, resetUiState } from '../app/uiStore.js'
import { createActiveSessionPoller } from '../app/useMainApp.js'
import { LiveTodoPanel, StreamingAssistant } from '../components/streamingAssistant.js'
import { LIGHT_THEME } from '../theme.js'

describe('StreamingAssistant & LiveTodoPanel theme selector scoping (B-08)', () => {
  beforeEach(() => {
    resetUiState()
    resetTurnState()
  })

  afterEach(() => {
    resetUiState()
    resetTurnState()
  })

  it('does not re-render StreamingAssistant or LiveTodoPanel on unrelated $uiState changes', async () => {
    patchTurnState({
      streaming: 'hello world',
      todos: [{ content: 'task 1', id: 't1', status: 'in_progress' }]
    })

    const assistantRenders: string[] = []
    const todoRenders: string[] = []
    const progress = { showProgressArea: true }

    const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const stderr = Object.assign(new PassThrough(), { isTTY: false })
    stdout.on('data', () => {})

    const instance = renderSync(
      <>
        <Profiler id="assistant" onRender={(_id, phase) => assistantRenders.push(phase)}>
          <StreamingAssistant
            cols={70}
            detailsMode="collapsed"
            detailsModeCommandOverride={false}
            progress={progress}
          />
        </Profiler>
        <Profiler id="todo" onRender={(_id, phase) => todoRenders.push(phase)}>
          <LiveTodoPanel />
        </Profiler>
      </>,
      {
        patchConsole: false,
        stderr: stderr as NodeJS.WriteStream,
        stdin: stdin as NodeJS.ReadStream,
        stdout: stdout as NodeJS.WriteStream
      }
    )

    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      const initialAssistant = assistantRenders.length
      const initialTodo = todoRenders.length

      // Patching unrelated $uiState fields must NOT trigger re-renders.
      patchUiState({ liveSessionCount: 3, sessionTitle: 'demo', status: 'working…' })
      patchUiState({ batteryStatus: { available: true, category: 'good', percent: 80, plugged: true } })
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(assistantRenders.length).toBe(initialAssistant)
      expect(todoRenders.length).toBe(initialTodo)

      // Actually changing theme DOES trigger a re-render.
      patchUiState({ theme: LIGHT_THEME })
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(assistantRenders.length).toBeGreaterThan(initialAssistant)
      expect(todoRenders.length).toBeGreaterThan(initialTodo)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})

describe('createActiveSessionPoller in-flight guard (B-08)', () => {
  beforeEach(() => {
    resetUiState()
  })

  afterEach(() => {
    resetUiState()
  })

  it('skips overlapping session.active_list polls while a request is in flight', async () => {
    patchUiState({ sid: 'sess-1' })

    let resolvePoll: ((v: unknown) => void) | null = null
    const gw = {
      request: vi.fn(
        () =>
          new Promise(res => {
            resolvePoll = res
          })
      )
    }

    const poller = createActiveSessionPoller(gw)

    expect(poller.refresh()).toBe(true)
    expect(poller.refresh()).toBe(false)
    expect(gw.request).toHaveBeenCalledTimes(1)

    resolvePoll?.({ sessions: [{ current: true, id: 'sess-1', title: 'My Chat' }] })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(getUiState().liveSessionCount).toBe(1)
    expect(getUiState().sessionTitle).toBe('My Chat')

    // After settling, the next poll runs normally.
    expect(poller.refresh()).toBe(true)
    expect(gw.request).toHaveBeenCalledTimes(2)

    poller.stop()
    expect(poller.refresh()).toBe(false)
  })
})
