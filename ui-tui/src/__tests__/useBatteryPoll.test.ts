import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $uiState, patchUiState, resetUiState } from '../app/uiStore.js'
import { sameBatteryInfo, toBatteryInfo, useBatteryPoll } from '../app/useBatteryPoll.js'

describe('toBatteryInfo', () => {
  it('returns null for a null payload', () => {
    expect(toBatteryInfo(null)).toBeNull()
  })

  it('maps a full reading through faithfully', () => {
    expect(toBatteryInfo({ available: true, category: 'warn', percent: 44, plugged: false })).toEqual({
      available: true,
      category: 'warn',
      percent: 44,
      plugged: false
    })
  })

  it('clamps and rounds the percent into 0-100', () => {
    expect(toBatteryInfo({ available: true, category: 'good', percent: 142.7, plugged: true })?.percent).toBe(100)
    expect(toBatteryInfo({ available: true, category: 'critical', percent: -5, plugged: false })?.percent).toBe(0)
    expect(toBatteryInfo({ available: true, category: 'warn', percent: 43.4, plugged: false })?.percent).toBe(43)
  })

  it('coerces a missing/invalid percent to null', () => {
    expect(toBatteryInfo({ available: true, category: 'dim' })?.percent).toBeNull()
  })

  it('falls back to the dim category for an unknown value', () => {
    expect(toBatteryInfo({ available: true, category: 'purple', percent: 50, plugged: false })?.category).toBe('dim')
  })

  it('treats a non-boolean plugged as unknown (null)', () => {
    expect(toBatteryInfo({ available: false, category: 'dim', percent: null })?.plugged).toBeNull()
  })
})

describe('useBatteryPoll equality guard (B-08)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetUiState()
  })

  afterEach(() => {
    resetUiState()
    vi.useRealTimers()
  })

  it('compares BatteryInfo values structurally', () => {
    const a = { available: true, category: 'good' as const, percent: 85, plugged: true }
    const b = { available: true, category: 'good' as const, percent: 85, plugged: true }
    const c = { available: true, category: 'good' as const, percent: 84, plugged: true }

    expect(sameBatteryInfo(a, b)).toBe(true)
    expect(sameBatteryInfo(a, c)).toBe(false)
    expect(sameBatteryInfo(null, null)).toBe(true)
    expect(sameBatteryInfo(a, null)).toBe(false)
  })

  it('skips patching $uiState when subsequent 30s readings are unchanged', async () => {
    let reading = { available: true, category: 'good', percent: 90, plugged: true }
    const gw = {
      request: vi.fn(() => Promise.resolve({ ...reading }))
    } as any

    patchUiState({ battery: true })

    let uiNotifications = 0
    const unsub = $uiState.listen(() => {
      uiNotifications += 1
    })

    const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const stderr = Object.assign(new PassThrough(), { isTTY: false })

    function Harness() {
      useBatteryPoll(gw)

      return null
    }

    const instance = renderSync(React.createElement(Harness), {
      patchConsole: false,
      stderr: stderr as NodeJS.WriteStream,
      stdin: stdin as NodeJS.ReadStream,
      stdout: stdout as NodeJS.WriteStream
    })

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(gw.request).toHaveBeenCalledTimes(1)
      expect(uiNotifications).toBe(1)

      // Next 30s poll returns identical values -> ZERO $uiState patches.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(gw.request).toHaveBeenCalledTimes(2)
      expect(uiNotifications).toBe(1)

      // Reading actually changes -> patches once.
      reading = { available: true, category: 'good', percent: 89, plugged: true }
      await vi.advanceTimersByTimeAsync(30_000)
      expect(gw.request).toHaveBeenCalledTimes(3)
      expect(uiNotifications).toBe(2)
      expect($uiState.get().batteryStatus?.percent).toBe(89)
    } finally {
      unsub()
      instance.unmount()
      instance.cleanup()
    }
  })
})
