import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ContextBreakdown, UsageStats } from '@/types/hermes'

import { ContextUsagePanel } from './context-usage-panel'

const initialUsage: UsageStats = {
  calls: 1,
  context_max: 272_000,
  context_percent: 47,
  context_used: 128_200,
  input: 0,
  output: 0,
  total: 0
}

const breakdown: ContextBreakdown = {
  categories: [{ color: 'teal', id: 'conversation', label: 'Conversation', tokens: 241_400 }],
  context_max: 272_000,
  context_percent: 89,
  context_used: 241_400,
  estimated_total: 286_600,
  model: 'test-model'
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ContextUsagePanel', () => {
  it('publishes once without refetching when publication recreates the callback', async () => {
    const requestGateway = vi.fn().mockResolvedValue(breakdown)
    const published = vi.fn()
    const renderedUsage: UsageStats[] = []

    function Harness() {
      const [currentUsage, setCurrentUsage] = useState(initialUsage)
      renderedUsage.push(currentUsage)

      return (
        <ContextUsagePanel
          currentUsage={currentUsage}
          onUsageSnapshot={snapshot => {
            published(snapshot)
            setCurrentUsage(current => ({ ...current, ...snapshot }))
          }}
          requestGateway={requestGateway}
          sessionId="runtime-1"
        />
      )
    }

    render(<Harness />)

    await waitFor(() => {
      expect(published).toHaveBeenCalledWith({
        context_max: 272_000,
        context_percent: 89,
        context_used: 241_400
      })
      expect(renderedUsage.at(-1)?.context_used).toBe(241_400)
    })
    await act(async () => {})

    expect(requestGateway).toHaveBeenCalledTimes(1)
    expect(requestGateway).toHaveBeenCalledWith('session.context_breakdown', { session_id: 'runtime-1' })
  })

  it('refetches when the session or gateway requester changes', async () => {
    const firstGateway = vi.fn().mockResolvedValue(breakdown)
    const secondGateway = vi.fn().mockResolvedValue(breakdown)

    const { rerender } = render(
      <ContextUsagePanel currentUsage={initialUsage} requestGateway={firstGateway} sessionId="runtime-1" />
    )

    await waitFor(() => expect(firstGateway).toHaveBeenCalledTimes(1))

    rerender(<ContextUsagePanel currentUsage={initialUsage} requestGateway={firstGateway} sessionId="runtime-2" />)

    await waitFor(() => {
      expect(firstGateway).toHaveBeenCalledTimes(2)
      expect(firstGateway).toHaveBeenLastCalledWith('session.context_breakdown', { session_id: 'runtime-2' })
    })

    rerender(<ContextUsagePanel currentUsage={initialUsage} requestGateway={secondGateway} sessionId="runtime-2" />)

    await waitFor(() => expect(secondGateway).toHaveBeenCalledTimes(1))
  })

  it('always shows cache hit rate and last-turn TPS telemetry (pending, live hit, and explicit 0% miss)', async () => {
    const requestGateway = vi.fn().mockResolvedValue(breakdown)

    const { container, rerender } = render(
      <ContextUsagePanel currentUsage={initialUsage} requestGateway={requestGateway} sessionId="runtime-1" />
    )

    await waitFor(() => expect(requestGateway).toHaveBeenCalledTimes(1))

    // Cold-resumed / before first live turn: telemetry footer still renders with pending hint.
    const telemetry = container.querySelector('[data-slot="context-usage-telemetry"]')
    expect(telemetry).not.toBeNull()
    expect(telemetry?.textContent).toContain('Prompt cache')
    expect(telemetry?.textContent).toContain('Last turn TPS')
    expect(telemetry?.textContent).toContain('After next turn')

    // After a live turn with cache hit + TPS.
    rerender(
      <ContextUsagePanel
        currentUsage={{
          ...initialUsage,
          cache_hit_percent: 94,
          last_cache_read: 410_000,
          last_latency_s: 24.9,
          last_output_tokens: 1_200,
          last_prompt_tokens: 436_000,
          last_tps: 48.2
        }}
        requestGateway={requestGateway}
        sessionId="runtime-1"
      />
    )
    expect(telemetry?.textContent).toContain('94% (410k / 436k)')
    expect(telemetry?.textContent).toContain('48.2 tok/s (1.2k / 24.9s)')

    // Explicit 0% cache miss stays visible instead of vanishing, and Vertex region
    // is kept out of the popover (switched via Ctrl+K instead).
    rerender(
      <ContextUsagePanel
        currentUsage={{
          ...initialUsage,
          cache_hit_percent: 0,
          last_cache_read: 0,
          last_latency_s: 10,
          last_output_tokens: 500,
          last_prompt_tokens: 200_000,
          last_tps: 50,
          vertex_region: 'us',
          vertex_region_failover: false
        }}
        requestGateway={requestGateway}
        sessionId="runtime-1"
      />
    )
    expect(telemetry?.textContent).toContain('0% (0 / 200k)')
    expect(telemetry?.textContent).toContain('50.0 tok/s (500 / 10.0s)')
    expect(telemetry?.textContent).not.toContain('Vertex region')
    expect(telemetry?.textContent).not.toContain('us (pinned)')
  })

  it('renders persisted cumulative session cache hit and token breakdown across restarts', async () => {
    const requestGateway = vi.fn().mockResolvedValue(breakdown)

    const { container } = render(
      <ContextUsagePanel
        currentUsage={{
          cache_hit_percent: 94,
          cache_read: 58_600_000,
          calls: 120,
          context_max: 1_048_576,
          context_percent: 41,
          context_used: 428_400,
          input: 1_470_000,
          last_cache_read: 410_000,
          last_latency_s: 12.5,
          last_output_tokens: 900,
          last_prompt_tokens: 436_000,
          last_tps: 72,
          output: 167_000,
          prompt: 60_070_000,
          session_cache_hit_percent: 98,
          total: 60_237_000
        }}
        requestGateway={requestGateway}
        sessionId="runtime-resumed"
      />
    )

    await waitFor(() => expect(requestGateway).toHaveBeenCalledTimes(1))

    const telemetry = container.querySelector('[data-slot="context-usage-telemetry"]')
    expect(telemetry?.textContent).toContain('94% (410k / 436k)')
    expect(telemetry?.textContent).toContain('Session cache')
    expect(telemetry?.textContent).toContain('98% (58.6M / 60.1M)')
    expect(telemetry?.textContent).toContain('Session tokens')
    expect(telemetry?.textContent).toContain('uncached 1.5M · out 167k')
    expect(telemetry?.textContent).toContain('72.0 tok/s (900 / 12.5s)')
  })
})
