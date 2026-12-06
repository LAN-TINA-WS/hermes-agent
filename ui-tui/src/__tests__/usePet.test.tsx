import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GatewayProvider } from '../app/gatewayContext.js'
import { resetOverlayState } from '../app/overlayStore.js'
import { $petFlash } from '../app/petFlashStore.js'
import { resetTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { $configMtime } from '../app/useConfigSync.js'
import { type PetRender, usePet } from '../app/usePet.js'

const frameA = [[[255, 0, 0, 255, 0, 0, 255, 255]]]
const frameB = [[[0, 255, 0, 255, 0, 255, 0, 255]]]

function mountUsePet(gw: { request: ReturnType<typeof vi.fn> }, rpc = vi.fn()) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  const state = { current: null as PetRender | null }

  function Harness() {
    state.current = usePet()

    return null
  }

  const instance = renderSync(
    <GatewayProvider value={{ gw: gw as any, rpc: rpc as any }}>
      <Harness />
    </GatewayProvider>,
    {
      patchConsole: false,
      stderr: stderr as NodeJS.WriteStream,
      stdin: stdin as NodeJS.ReadStream,
      stdout: stdout as NodeJS.WriteStream
    }
  )

  return { instance, rpc, state }
}

describe('usePet polling, recovery safety, and frameMs (B-05)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetUiState()
    resetTurnState()
    resetOverlayState()
    $petFlash.set(null)
    $configMtime.set(0)
  })

  afterEach(() => {
    resetUiState()
    resetTurnState()
    resetOverlayState()
    $petFlash.set(null)
    $configMtime.set(0)
    vi.useRealTimers()
  })

  it('does not poll when ui.sid is null and never calls rpc()', async () => {
    const gw = { request: vi.fn(() => Promise.resolve({ enabled: false })) }
    const { instance, rpc } = mountUsePet(gw)

    try {
      await vi.advanceTimersByTimeAsync(10_000)

      expect(gw.request).not.toHaveBeenCalled()
      expect(rpc).not.toHaveBeenCalled()
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('calls gw.request quietly, stops polling when disabled, and re-checks on config mtime', async () => {
    let petEnabled = false
    const gw = {
      request: vi.fn(() =>
        Promise.resolve(
          petEnabled
            ? { enabled: true, frameMs: 300, frames: [frameA, frameB], scale: 1, slug: 'cat' }
            : { enabled: false }
        )
      )
    }

    patchUiState({ sid: 'sess-1' })
    const { instance, rpc, state } = mountUsePet(gw)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(gw.request).toHaveBeenCalledTimes(1)
      expect(gw.request).toHaveBeenCalledWith('pet.cells', { graphics: expect.any(Boolean), state: 'idle' })
      expect(rpc).not.toHaveBeenCalled()
      expect(state.current?.enabled).toBe(false)

      // While disabled, advancing past multiple 2.5s intervals must NOT poll.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(gw.request).toHaveBeenCalledTimes(1)

      // Config edit bumps $configMtime -> triggers a re-check and enables pet.
      petEnabled = true
      $configMtime.set(1700000001)
      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(1)

      expect(gw.request).toHaveBeenCalledTimes(2)
      expect(state.current?.enabled).toBe(true)
      expect(state.current?.grid).toEqual(frameA)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('guards against overlapping in-flight requests and ignores late results after unmount', async () => {
    let resolveReq: ((v: unknown) => void) | null = null
    const gw = {
      request: vi.fn(
        () =>
          new Promise(res => {
            resolveReq = res
          })
      )
    }

    patchUiState({ sid: 'sess-1' })
    const { instance, state } = mountUsePet(gw)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(gw.request).toHaveBeenCalledTimes(1)

      // Multiple 2.5s ticks while the first request is still pending must not stack RPCs.
      await vi.advanceTimersByTimeAsync(7_500)
      expect(gw.request).toHaveBeenCalledTimes(1)

      // Unmount before response resolves — late payload must not update state.
      instance.unmount()
      instance.cleanup()

      resolveReq?.({ enabled: true, frameMs: 200, frames: [frameA], scale: 1, slug: 'cat' })
      await Promise.resolve()
      await Promise.resolve()

      expect(state.current?.enabled).toBe(false)
    } finally {
      instance.cleanup()
    }
  })

  it('honors entry.frameMs instead of hardcoded 160ms', async () => {
    const gw = {
      request: vi.fn(() =>
        Promise.resolve({
          enabled: true,
          frameMs: 400,
          frames: [frameA, frameB],
          scale: 1,
          slug: 'cat'
        })
      )
    }

    patchUiState({ sid: 'sess-1' })
    const { instance, state } = mountUsePet(gw)

    try {
      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.current?.enabled).toBe(true)
      expect(state.current?.grid).toEqual(frameA)

      // At 200ms (past old hardcoded 160ms, before 400ms), frame must NOT have advanced.
      await vi.advanceTimersByTimeAsync(200)
      expect(state.current?.grid).toEqual(frameA)

      // At 400ms+, frame advances to frameB.
      await vi.advanceTimersByTimeAsync(220)
      expect(state.current?.grid).toEqual(frameB)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})
