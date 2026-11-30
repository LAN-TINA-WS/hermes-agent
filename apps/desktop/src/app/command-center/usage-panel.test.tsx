// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesApi from '@/hermes'
import { compactNumber } from '@/lib/format'
import { $activeGatewayProfile } from '@/store/profile'
import type { AnalyticsResponse } from '@/types/hermes'

const getUsageAnalytics = vi.fn()
const getStatus = vi.fn()
const getLogs = vi.fn()

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<typeof HermesApi>()),
  getLogs: (params: unknown) => getLogs(params),
  getStatus: () => getStatus(),
  getUsageAnalytics: (days: number) => getUsageAnalytics(days)
}))

const { CommandCenterView, UsagePanel } = await import('./index')

function makeAnalytics(overrides: Partial<AnalyticsResponse> = {}): AnalyticsResponse {
  return {
    by_model: [
      {
        api_calls: 120,
        cache_read_tokens: 2_800_000_000,
        cache_write_tokens: 100_000_000,
        estimated_cost: 12.5,
        input_tokens: 80_000_000,
        model: 'anthropic/claude-opus-4',
        output_tokens: 4_300_000,
        sessions: 24
      },
      {
        api_calls: 40,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        estimated_cost: 3.1,
        input_tokens: 250_000_000,
        model: 'openai/gpt-5',
        output_tokens: 10_000_000,
        sessions: 10
      }
    ],
    daily: [
      {
        actual_cost: 0,
        api_calls: 10,
        cache_read_tokens: 20_000,
        cache_write_tokens: 5_000,
        day: '2026-11-28',
        estimated_cost: 0.2,
        input_tokens: 5_000,
        output_tokens: 2_000,
        reasoning_tokens: 500,
        sessions: 2
      },
      {
        actual_cost: 0,
        api_calls: 150,
        cache_read_tokens: 3_000_000_000,
        cache_write_tokens: 150_000_000,
        day: '2026-11-29',
        estimated_cost: 14.0,
        input_tokens: 334_300_000,
        output_tokens: 14_300_000,
        reasoning_tokens: 2_000_000,
        sessions: 32
      }
    ],
    period_days: 30,
    skills: {
      summary: {
        distinct_skills_used: 1,
        total_skill_actions: 5,
        total_skill_edits: 0,
        total_skill_loads: 5
      },
      top_skills: [
        {
          last_used_at: 1700000000,
          manage_count: 0,
          percentage: 100,
          skill: 'systematic-debugging',
          total_count: 5,
          view_count: 5
        }
      ]
    },
    totals: {
      total_actual_cost: 0,
      total_api_calls: 160,
      total_cache_read: 3_000_000_000,
      total_cache_write: 150_000_000,
      total_estimated_cost: 15.6,
      total_input: 334_300_000,
      total_output: 14_300_000,
      total_reasoning: 2_000_000,
      total_sessions: 34
    },
    ...overrides
  }
}

beforeEach(() => {
  $activeGatewayProfile.set('default')
  getUsageAnalytics.mockResolvedValue(makeAnalytics())
  getStatus.mockResolvedValue({
    active_sessions: 1,
    gateway_running: true,
    version: '0.17.0'
  })
  getLogs.mockResolvedValue({ file: 'agent', lines: [] })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('compactNumber', () => {
  it('formats billions with the B tier and preserves lower unit thresholds', () => {
    expect(compactNumber(0)).toBe('0')
    expect(compactNumber(999)).toBe('999')
    expect(compactNumber(1_000)).toBe('1k')
    expect(compactNumber(1_230)).toBe('1.2k')
    expect(compactNumber(999_949_999)).toBe('999.9M')
    expect(compactNumber(999_950_000)).toBe('1B')
    expect(compactNumber(1_000_000_000)).toBe('1B')
    expect(compactNumber(2_900_000_000)).toBe('2.9B')
    expect(compactNumber(3_484_300_000)).toBe('3.48B')
    expect(compactNumber(12_340_000_000)).toBe('12.3B')
  })
})

describe('UsagePanel cached tokens accounting', () => {
  it('counts cache_read + cache_write in totals, hit rate, and model ranking', () => {
    const data = makeAnalytics()

    render(<UsagePanel error="" loading={false} onRefresh={vi.fn()} period={30} usage={data} />)

    // Total prompt = 334.3M + 3B + 150M = 3.4843B -> 3.48B; output = 14.3M.
    expect(screen.getByText('3.48B / 14.3M')).toBeTruthy()
    // Cached total = 3B + 150M = 3.15B with 90% hit rate and 334.3M uncached input hint.
    expect(screen.getByText('3.15B')).toBeTruthy()
    expect(screen.getByText(/90% hit rate/)).toBeTruthy()
    expect(screen.getByText(/uncached 334\.3M/)).toBeTruthy()

    // Model ranking must sort by total including cache tokens:
    // claude-opus-4 (2.98B) ranks above gpt-5 (260M) despite lower uncached input.
    const modelItems = screen.getAllByText(/anthropic\/claude-opus-4|openai\/gpt-5/)
    expect(modelItems[0]?.textContent).toBe('anthropic/claude-opus-4')
    expect(modelItems[1]?.textContent).toBe('openai/gpt-5')
    expect(screen.getByText('2.98B')).toBeTruthy()
    expect(screen.getByText('97% cached')).toBeTruthy()
  })

  it('uses canonical total_prompt without double-counting cached tokens', () => {
    const data = makeAnalytics({
      totals: {
        total_actual_cost: 0,
        total_api_calls: 10,
        total_cache_read: 800_000,
        total_cache_write: 100_000,
        total_estimated_cost: 0.5,
        total_input: 100_000,
        total_output: 50_000,
        total_prompt: 1_000_000,
        total_reasoning: 10_000,
        total_sessions: 2
      }
    })

    render(<UsagePanel error="" loading={false} onRefresh={vi.fn()} period={30} usage={data} />)

    expect(screen.getByText('1M / 50k')).toBeTruthy()
    expect(screen.getByText('900k')).toBeTruthy()
    expect(screen.getByText(/90% hit rate/)).toBeTruthy()
  })
})

describe('CommandCenterView usage interactions', () => {
  it('marks the header period selector with no-drag and shows loading state when switching 30d -> 7d', async () => {
    let resolve7d: (value: AnalyticsResponse) => void = () => undefined

    getUsageAnalytics.mockImplementation((days: number) => {
      if (days === 7) {
        return new Promise<AnalyticsResponse>(resolve => {
          resolve7d = resolve
        })
      }

      return Promise.resolve(makeAnalytics({ period_days: days }))
    })

    const { container } = render(
      <MemoryRouter initialEntries={['/command-center?section=usage']}>
        <CommandCenterView
          initialSection="usage"
          onClose={vi.fn()}
          onDeleteSession={vi.fn().mockResolvedValue(undefined)}
          onOpenSession={vi.fn()}
        />
      </MemoryRouter>
    )

    expect(await screen.findByText('3.48B / 14.3M')).toBeTruthy()

    const periodButton7d = screen.getByRole('button', { name: '7d' })
    const noDragAncestor = periodButton7d.closest('.\\[-webkit-app-region\\:no-drag\\]')
    expect(noDragAncestor).not.toBeNull()

    await act(async () => {
      fireEvent.click(periodButton7d)
    })

    await waitFor(() => expect(getUsageAnalytics).toHaveBeenCalledWith(7))
    expect(screen.getByRole('status')).toBeTruthy()
    expect(container.querySelector('[data-refreshing="true"]')).not.toBeNull()

    await act(async () => {
      resolve7d(
        makeAnalytics({
          period_days: 7,
          totals: {
            total_actual_cost: 0,
            total_api_calls: 25,
            total_cache_read: 400_000,
            total_cache_write: 0,
            total_estimated_cost: 0.4,
            total_input: 100_000,
            total_output: 20_000,
            total_reasoning: 0,
            total_sessions: 5
          }
        })
      )
    })

    expect(await screen.findByText('500k / 20k')).toBeTruthy()
    expect(container.querySelector('[data-refreshing="true"]')).toBeNull()
  })

  it('shows an error alert if a period switch fails instead of silently freezing old stats', async () => {
    getUsageAnalytics.mockImplementation((days: number) => {
      if (days === 90) {
        return Promise.reject(new Error('backend timeout'))
      }

      return Promise.resolve(makeAnalytics({ period_days: days }))
    })

    render(
      <MemoryRouter initialEntries={['/command-center?section=usage']}>
        <CommandCenterView
          initialSection="usage"
          onClose={vi.fn()}
          onDeleteSession={vi.fn().mockResolvedValue(undefined)}
          onOpenSession={vi.fn()}
        />
      </MemoryRouter>
    )

    expect(await screen.findByText('3.48B / 14.3M')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '90d' }))
    })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('backend timeout')
  })

  it('reloads usage analytics when the active gateway profile switches', async () => {
    render(
      <MemoryRouter initialEntries={['/command-center?section=usage']}>
        <CommandCenterView
          initialSection="usage"
          onClose={vi.fn()}
          onDeleteSession={vi.fn().mockResolvedValue(undefined)}
          onOpenSession={vi.fn()}
        />
      </MemoryRouter>
    )

    expect(await screen.findByText('3.48B / 14.3M')).toBeTruthy()
    expect(getUsageAnalytics).toHaveBeenCalledTimes(1)

    getUsageAnalytics.mockResolvedValueOnce(
      makeAnalytics({
        period_days: 30,
        totals: {
          total_actual_cost: 0,
          total_api_calls: 7,
          total_cache_read: 50_000,
          total_cache_write: 0,
          total_estimated_cost: 0.1,
          total_input: 50_000,
          total_output: 10_000,
          total_reasoning: 0,
          total_sessions: 2
        }
      })
    )

    await act(async () => {
      $activeGatewayProfile.set('work')
    })

    await waitFor(() => expect(getUsageAnalytics).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('100k / 10k')).toBeTruthy()
  })
})
