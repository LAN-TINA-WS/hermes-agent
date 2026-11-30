import { useEffect, useMemo, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { compactNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ContextBreakdown, ContextUsageCategory, UsageStats } from '@/types/hermes'

interface ContextUsagePanelProps {
  currentUsage: UsageStats
  onUsageSnapshot?: (usage: Pick<UsageStats, 'context_max' | 'context_percent' | 'context_used'>) => void
  requestGateway: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>
  sessionId: string | null
}

export function ContextUsagePanel({
  currentUsage,
  onUsageSnapshot,
  requestGateway,
  sessionId
}: ContextUsagePanelProps) {
  const { t } = useI18n()
  const copy = t.shell.statusbar.contextUsagePanel
  const [breakdown, setBreakdown] = useState<ContextBreakdown | null>(null)
  const [loading, setLoading] = useState(false)
  const onUsageSnapshotRef = useRef(onUsageSnapshot)
  onUsageSnapshotRef.current = onUsageSnapshot

  useEffect(() => {
    if (!sessionId) {
      setBreakdown(null)
      setLoading(false)

      return
    }

    let cancelled = false
    setBreakdown(null)
    setLoading(true)

    void requestGateway<ContextBreakdown>('session.context_breakdown', { session_id: sessionId })
      .then(data => {
        if (!cancelled) {
          setBreakdown(data)
          onUsageSnapshotRef.current?.({
            context_max: data.context_max,
            context_percent: data.context_percent,
            context_used: data.context_used
          })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBreakdown(null)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [requestGateway, sessionId])

  const contextMax = breakdown?.context_max ?? currentUsage.context_max ?? 0
  const contextUsed = breakdown?.context_used ?? currentUsage.context_used ?? 0

  const contextPercent = Math.max(
    0,
    Math.min(100, Math.round(breakdown?.context_percent ?? currentUsage.context_percent ?? 0))
  )

  const categories = useMemo(
    () =>
      (breakdown?.categories ?? []).map(category => ({
        ...category,
        label: copy.categories[category.id as keyof typeof copy.categories] ?? category.label
      })),
    [breakdown?.categories, copy]
  )

  const segmentTotal = categories.reduce((sum, category) => sum + category.tokens, 0)
  const barCapacity = Math.max(contextMax, segmentTotal, 1)

  const cumulativeUncachedInput = Math.max(0, currentUsage.input ?? 0)
  const cumulativeCacheRead = Math.max(0, currentUsage.cache_read ?? 0)
  const cumulativeCacheWrite = Math.max(0, currentUsage.cache_write ?? 0)
  const cumulativeOutput = Math.max(0, currentUsage.output ?? 0)

  const cumulativePrompt = Math.max(
    currentUsage.prompt ?? 0,
    cumulativeUncachedInput + cumulativeCacheRead + cumulativeCacheWrite
  )

  const cumulativeTotal = Math.max(currentUsage.total ?? 0, cumulativePrompt + cumulativeOutput)

  const sessionCacheHitPercent =
    typeof currentUsage.session_cache_hit_percent === 'number'
      ? Math.max(0, Math.min(100, Math.round(currentUsage.session_cache_hit_percent)))
      : cumulativePrompt > 0 && (cumulativeCacheRead > 0 || (currentUsage.calls ?? 0) > 0)
        ? Math.max(0, Math.min(100, Math.round((cumulativeCacheRead / cumulativePrompt) * 100)))
        : null

  return (
    <div className="flex w-72 flex-col gap-3 p-3 text-[0.75rem]" data-slot="context-usage-panel">
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-medium text-foreground">{copy.title}</p>

        <span className="text-[0.6875rem] text-muted-foreground">
          {copy.tokenSummary(`~${compactNumber(contextUsed)}`, compactNumber(contextMax))}
        </span>
      </div>

      <p className="text-[0.6875rem] text-foreground">{copy.percentFull(contextPercent)}</p>

      <ContextUsageBar capacity={barCapacity} categories={categories} />

      <ul className="flex flex-col gap-1.5">
        {categories.map(category => (
          <li className="flex items-center justify-between gap-2" key={category.id}>
            <span className="flex min-w-0 items-center gap-2">
              <span className="size-2 shrink-0 rounded-[2px]" style={{ background: category.color }} />

              <span className="truncate text-muted-foreground">{category.label}</span>
            </span>

            <span className="shrink-0 tabular-nums text-foreground">{compactNumber(category.tokens)}</span>
          </li>
        ))}
      </ul>

      {loading && <p className="text-[0.6875rem] text-muted-foreground">{copy.loading}</p>}

      {!loading && !categories.length && <p className="text-[0.6875rem] text-muted-foreground">{copy.empty}</p>}

      <div
        className="flex flex-col gap-1 border-t border-(--ui-stroke-tertiary) pt-2 text-[0.6875rem]"
        data-slot="context-usage-telemetry"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{copy.cacheHit}</span>
          {typeof currentUsage.cache_hit_percent === 'number' ? (
            <span className="tabular-nums text-foreground">
              {Math.max(0, Math.min(100, Math.round(currentUsage.cache_hit_percent)))}%
              {typeof currentUsage.last_prompt_tokens === 'number' && currentUsage.last_prompt_tokens > 0
                ? ` (${compactNumber(currentUsage.last_cache_read ?? 0)} / ${compactNumber(currentUsage.last_prompt_tokens)})`
                : currentUsage.last_cache_read
                  ? t.shellExtras.cacheReadSuffix(compactNumber(currentUsage.last_cache_read))
                  : cumulativeCacheRead > 0 && cumulativePrompt > 0
                    ? ` (${compactNumber(cumulativeCacheRead)} / ${compactNumber(cumulativePrompt)})`
                    : ''}
            </span>
          ) : (
            <span className="text-muted-foreground">{copy.pendingTurn}</span>
          )}
        </div>

        {sessionCacheHitPercent !== null && cumulativePrompt > 0 && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{copy.sessionCacheHit}</span>
            <span className="tabular-nums text-foreground">
              {sessionCacheHitPercent}% ({compactNumber(cumulativeCacheRead)} / {compactNumber(cumulativePrompt)})
            </span>
          </div>
        )}

        {cumulativeTotal > 0 && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{copy.sessionTokens}</span>
            <span className="tabular-nums text-foreground">
              {copy.sessionTokenBreakdown(compactNumber(cumulativeUncachedInput), compactNumber(cumulativeOutput))}
            </span>
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{copy.lastTurnTps}</span>
          {typeof currentUsage.last_tps === 'number' && currentUsage.last_tps > 0 ? (
            <span className="tabular-nums text-foreground">
              {currentUsage.last_tps.toFixed(1)} tok/s
              {typeof currentUsage.last_output_tokens === 'number' &&
              currentUsage.last_output_tokens > 0 &&
              typeof currentUsage.last_latency_s === 'number' &&
              currentUsage.last_latency_s > 0
                ? ` (${compactNumber(currentUsage.last_output_tokens)} / ${currentUsage.last_latency_s.toFixed(1)}s)`
                : ''}
            </span>
          ) : (
            <span className="text-muted-foreground">{copy.pendingTurn}</span>
          )}
        </div>
      </div>
    </div>
  )
}

function ContextUsageBar({
  capacity,
  categories
}: {
  capacity: number
  categories: readonly ContextUsageCategory[]
}) {
  return (
    <div
      className={cn(
        'flex h-1.5 overflow-hidden rounded-full',
        categories.length ? 'bg-(--ui-stroke-tertiary)' : 'dither bg-(--ui-bg-elevated)'
      )}
      data-slot="context-usage-bar"
    >
      {categories.map(category => (
        <span
          className="h-full min-w-px"
          key={category.id}
          style={{
            background: category.color,
            width: `${(category.tokens / capacity) * 100}%`
          }}
        />
      ))}
    </div>
  )
}
