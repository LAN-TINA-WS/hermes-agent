import { afterEach, describe, expect, it, vi } from 'vitest'

import { TerminalQuerier } from '../../packages/hermes-ink/src/ink/terminal-querier.js'
import { readOsc52Clipboard } from '../lib/osc52.js'

describe('readOsc52Clipboard (TUI-03)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns null when querier is null', async () => {
    await expect(readOsc52Clipboard(null, 200)).resolves.toBeNull()
  })

  it('flushes immediately and resolves quickly to null when DA1 arrives before timeoutMs', async () => {
    const writes: string[] = []
    let querier!: TerminalQuerier

    const stdout = {
      write: (chunk: string) => {
        writes.push(chunk)
        if (chunk.includes('\x1b[c')) {
          setTimeout(() => {
            querier.onResponse({ params: [62, 22], type: 'da1' })
          }, 1)
        }
        return true
      }
    } as unknown as NodeJS.WriteStream

    querier = new TerminalQuerier(stdout)

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const start = Date.now()
    const result = await readOsc52Clipboard(querier as unknown as Parameters<typeof readOsc52Clipboard>[0], 500)
    const elapsed = Date.now() - start

    expect(result).toBeNull()
    expect(writes.some(w => w.includes(']52;c;?'))).toBe(true)
    expect(writes.some(w => w.includes('\x1b[c'))).toBe(true)
    // Must not stall for the full 500ms timeout when DA1 returns in 1ms
    expect(elapsed).toBeLessThan(150)
    expect(clearTimeoutSpy).toHaveBeenCalled()
  })

  it('resolves to null at timeoutMs without hanging or leaking timers when terminal drops DA1', async () => {
    vi.useFakeTimers()
    const writes: string[] = []
    const stdout = {
      write: (chunk: string) => {
        writes.push(chunk)
        return true
      }
    } as unknown as NodeJS.WriteStream

    const querier = new TerminalQuerier(stdout)
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')

    let settled = false
    const pending = readOsc52Clipboard(querier as unknown as Parameters<typeof readOsc52Clipboard>[0], 150).then(res => {
      settled = true
      return res
    })

    // Both OSC 52 query and DA1 flush sentinel should be emitted immediately
    expect(writes.some(w => w.includes(']52;c;?'))).toBe(true)
    expect(writes.some(w => w.includes('\x1b[c'))).toBe(true)

    await vi.advanceTimersByTimeAsync(149)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBeNull()
    expect(settled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(clearTimeoutSpy).toHaveBeenCalled()
  })

  it('does not hang or produce unhandled rejection if querier.flush() rejects', async () => {
    vi.useFakeTimers()
    const fakeQuerier = {
      flush: vi.fn().mockRejectedValue(new Error('stream closed')),
      send: vi.fn().mockReturnValue(new Promise(() => {}))
    }

    const pending = readOsc52Clipboard(fakeQuerier, 100)
    await vi.advanceTimersByTimeAsync(100)

    await expect(pending).resolves.toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns null without rejecting or leaking timers when querier.send or querier.flush throws synchronously', async () => {
    vi.useFakeTimers()

    const sendThrowsQuerier = {
      flush: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(() => {
        throw new Error('sync send failure')
      })
    }
    await expect(readOsc52Clipboard(sendThrowsQuerier, 100)).resolves.toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    const flushThrowsQuerier = {
      flush: vi.fn(() => {
        throw new Error('sync flush failure')
      }),
      send: vi.fn().mockReturnValue(new Promise(() => {}))
    }
    await expect(readOsc52Clipboard(flushThrowsQuerier, 100)).resolves.toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('decodes valid OSC 52 base64 clipboard reply', async () => {
    const writes: string[] = []
    let querier!: TerminalQuerier
    const payload = Buffer.from('hello 世界', 'utf8').toString('base64')

    const stdout = {
      write: (chunk: string) => {
        writes.push(chunk)
        if (chunk.includes('\x1b[c')) {
          setTimeout(() => {
            querier.onResponse({ code: 52, data: `c;${payload}`, type: 'osc' })
            querier.onResponse({ params: [62, 22], type: 'da1' })
          }, 1)
        }
        return true
      }
    } as unknown as NodeJS.WriteStream

    querier = new TerminalQuerier(stdout)
    const result = await readOsc52Clipboard(querier as unknown as Parameters<typeof readOsc52Clipboard>[0], 500)

    expect(result).toBe('hello 世界')
  })
})
