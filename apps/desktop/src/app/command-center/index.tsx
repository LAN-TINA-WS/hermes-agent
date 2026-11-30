import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { LogTail } from '@/components/chat/log-tail'
import { PageLoader } from '@/components/page-loader'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/search-field'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ResponsiveTabs } from '@/components/ui/tab-dropdown'
import { Tip } from '@/components/ui/tooltip'
import { getActionStatus, getLogs, getStatus, getUsageAnalytics, restartGateway, updateHermes } from '@/hermes'
import type { ActionStatusResponse, AnalyticsResponse, StatusResponse } from '@/hermes'
import { useI18n } from '@/i18n'
import { sessionTitle } from '@/lib/chat-runtime'
import { compactNumber } from '@/lib/format'
import {
  Activity,
  AlertCircle,
  BarChart3,
  Bookmark,
  BookmarkFilled,
  Download,
  Loader2,
  MessageCircle,
  Trash2,
  Wrench
} from '@/lib/icons'
import { exportSession } from '@/lib/session-export'
import { fmtDateTime } from '@/lib/time'
import { useStoreSelector } from '@/lib/use-session-slice'
import { cn } from '@/lib/utils'
import { upsertDesktopActionTask } from '@/store/activity'
import { $pinnedSessionIds, pinSession, unpinSession } from '@/store/layout'
import { $sessions, sessionPinId } from '@/store/session'

import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'
import { useRefreshHotkey } from '../hooks/use-refresh-hotkey'
import { useRouteEnumParam } from '../hooks/use-route-enum-param'
import { OverlayMain, OverlayNav, OverlaySplitLayout } from '../overlays/overlay-split-layout'
import { OverlayView } from '../overlays/overlay-view'

import { MaintenancePanel } from './maintenance'

export type CommandCenterSection = 'maintenance' | 'sessions' | 'system' | 'usage'

const SECTIONS = ['sessions', 'system', 'usage', 'maintenance'] as const satisfies readonly CommandCenterSection[]

const LOG_FILES = ['agent', 'errors', 'gateway', 'desktop'] as const
const LOG_LEVELS = ['ALL', 'INFO', 'WARNING', 'ERROR'] as const

const USAGE_PERIODS = [7, 30, 90] as const
type UsagePeriod = (typeof USAGE_PERIODS)[number]

// Stable empty arrays so the selector returns the same reference when we're
// not on the Sessions tab — useStoreSelector bails out on Object.is, so the
// component never re-renders from $sessions ticks while on System/Usage/etc.
const EMPTY_SESSIONS: readonly never[] = []
const EMPTY_PINNED: readonly string[] = []

interface CommandCenterViewProps {
  initialSection?: CommandCenterSection
  onClose: () => void
  onDeleteSession: (sessionId: string) => Promise<void>
  // Accepted for call-site parity; navigation lives in the global Cmd+K palette.
  onNavigateRoute?: (path: string) => void
  onOpenSession: (sessionId: string) => void
}

function formatTimestamp(value?: number | null): string {
  if (!value) {
    return ''
  }

  const date = new Date(value * 1000)

  if (Number.isNaN(date.getTime())) {
    return ''
  }

  return fmtDateTime.format(date)
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs)

    return () => window.clearTimeout(id)
  }, [delayMs, value])

  return debounced
}

function RowIconButton({
  children,
  className,
  onClick,
  title
}: {
  children: ReactNode
  className?: string
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
  title: string
}) {
  return (
    <Tip label={title}>
      <Button
        aria-label={title}
        className={cn('text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground', className)}
        onClick={onClick}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        {children}
      </Button>
    </Tip>
  )
}

function EmptyPanel({ action, description, title }: { action?: ReactNode; description: string; title?: string }) {
  return (
    <div className="grid min-h-48 place-items-center px-6 text-center">
      <div>
        {title && (
          <div className="text-[length:var(--conversation-text-font-size)] font-medium text-foreground">{title}</div>
        )}
        <div className="mt-1 text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
          {description}
        </div>
        {action && <div className="mt-3 flex justify-center">{action}</div>}
      </div>
    </div>
  )
}

export function CommandCenterView({ initialSection, onClose, onDeleteSession, onOpenSession }: CommandCenterViewProps) {
  const { t } = useI18n()
  const cc = t.commandCenter
  // $sessions ticks on every streaming token (title updates, new sessions),
  // but we only need the data on the Sessions tab. Subscribe conditionally so
  // the System/Usage/Maintenance tabs don't re-render on every stream delta.
  const [section, setSection] = useRouteEnumParam('section', SECTIONS, initialSection ?? 'sessions')
  const sessions = useStoreSelector($sessions, s => (section === 'sessions' ? s : EMPTY_SESSIONS))
  const pinnedSessionIds = useStoreSelector($pinnedSessionIds, s => (section === 'sessions' ? s : EMPTY_PINNED))

  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [logFile, setLogFile] = useState<(typeof LOG_FILES)[number]>('agent')
  const [logLevel, setLogLevel] = useState<(typeof LOG_LEVELS)[number]>('ALL')
  const [logQuery, setLogQuery] = useState('')
  const [systemLoading, setSystemLoading] = useState(false)
  const [systemError, setSystemError] = useState('')
  const [systemAction, setSystemAction] = useState<ActionStatusResponse | null>(null)
  const [systemActionBusy, setSystemActionBusy] = useState(false)
  const [usagePeriod, setUsagePeriod] = useState<UsagePeriod>(30)
  const [usage, setUsage] = useState<AnalyticsResponse | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageError, setUsageError] = useState('')
  const [profileEpoch, setProfileEpoch] = useState(0)
  const mountedRef = useRef(true)
  const systemRequestRef = useRef(0)
  const systemActionEpochRef = useRef(0)
  const usageRequestRef = useRef(0)

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
    }
  }, [])

  useOnProfileSwitch(() => {
    systemRequestRef.current += 1
    systemActionEpochRef.current += 1
    usageRequestRef.current += 1
    setStatus(null)
    setLogs([])
    setSystemError('')
    setSystemAction(null)
    setSystemActionBusy(false)
    setUsage(null)
    setUsageError('')
    setProfileEpoch(epoch => epoch + 1)
  })

  const debouncedQuery = useDebouncedValue(query.trim(), 180)

  const filteredSessions = useMemo(() => {
    const sorted = [...sessions].sort((a, b) => {
      const left = a.last_active || a.started_at || 0
      const right = b.last_active || b.started_at || 0

      return right - left
    })

    const needle = debouncedQuery.toLowerCase()

    if (!needle) {
      return sorted
    }

    return sorted.filter(session => {
      const haystack = `${sessionTitle(session)} ${session.id}`.toLowerCase()

      return haystack.includes(needle)
    })
  }, [debouncedQuery, sessions])

  const refreshSystem = useCallback(async () => {
    const requestId = systemRequestRef.current + 1
    systemRequestRef.current = requestId
    setSystemLoading(true)
    setSystemError('')

    try {
      const [nextStatus, nextLogs] = await Promise.all([
        getStatus(),
        getLogs({
          file: logFile,
          level: logLevel,
          lines: 200
        })
      ])

      if (mountedRef.current && systemRequestRef.current === requestId) {
        setStatus(nextStatus)
        setLogs(nextLogs.lines)
      }
    } catch (error) {
      if (mountedRef.current && systemRequestRef.current === requestId) {
        setSystemError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current && systemRequestRef.current === requestId) {
        setSystemLoading(false)
      }
    }
  }, [logFile, logLevel])

  const refreshUsage = useCallback(async (days: UsagePeriod) => {
    const requestId = usageRequestRef.current + 1
    usageRequestRef.current = requestId
    setUsageLoading(true)
    setUsageError('')

    try {
      const response = await getUsageAnalytics(days)

      if (usageRequestRef.current === requestId) {
        setUsage(response)
      }
    } catch (error) {
      if (usageRequestRef.current === requestId) {
        setUsageError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (usageRequestRef.current === requestId) {
        setUsageLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    // Refetch when the panel opens, on profile switches, and whenever the log
    // file/level filters change (refreshSystem's identity tracks them).
    if (section === 'system') {
      void refreshSystem()
    }
  }, [profileEpoch, refreshSystem, section])

  useEffect(() => {
    if (section === 'usage') {
      void refreshUsage(usagePeriod)
    }
  }, [profileEpoch, refreshUsage, section, usagePeriod])

  useRefreshHotkey(() => {
    if (section === 'system') {
      void refreshSystem()
    } else if (section === 'usage') {
      void refreshUsage(usagePeriod)
    }
  })

  const sessionListHasResults = filteredSessions.length > 0

  // Client-side substring filter over the fetched tail (matches `hermes logs --search`).
  const visibleLogs = useMemo(() => {
    const needle = logQuery.trim().toLowerCase()

    if (!needle) {
      return logs
    }

    return logs.filter(line => line.toLowerCase().includes(needle))
  }, [logQuery, logs])

  const runSystemAction = useCallback(
    async (kind: 'restart' | 'update') => {
      if (systemActionBusy) {
        return
      }

      const epoch = systemActionEpochRef.current
      setSystemActionBusy(true)
      setSystemError('')

      try {
        const started = kind === 'restart' ? await restartGateway() : await updateHermes()
        let nextStatus: ActionStatusResponse | null = null

        for (let attempt = 0; attempt < 18; attempt += 1) {
          if (!mountedRef.current || systemActionEpochRef.current !== epoch) {
            return
          }

          await new Promise(resolve => window.setTimeout(resolve, 1200))

          if (!mountedRef.current || systemActionEpochRef.current !== epoch) {
            return
          }

          const polled = await getActionStatus(started.name, 180)

          if (!mountedRef.current || systemActionEpochRef.current !== epoch) {
            return
          }

          nextStatus = polled
          setSystemAction(polled)
          upsertDesktopActionTask(polled)

          if (!polled.running) {
            break
          }
        }

        if (!nextStatus && mountedRef.current && systemActionEpochRef.current === epoch) {
          const pendingStatus = {
            exit_code: null,
            lines: [cc.actionStartedWaiting],
            name: started.name,
            pid: started.pid,
            running: true
          }

          setSystemAction(pendingStatus)
          upsertDesktopActionTask(pendingStatus)
        }
      } catch (error) {
        if (mountedRef.current && systemActionEpochRef.current === epoch) {
          setSystemError(error instanceof Error ? error.message : String(error))
        }
      } finally {
        if (mountedRef.current && systemActionEpochRef.current === epoch) {
          setSystemActionBusy(false)
          void refreshSystem()
        }
      }
    },
    [cc, refreshSystem, systemActionBusy]
  )

  const navGroups = useMemo(
    () =>
      SECTIONS.map(value => ({
        active: section === value,
        icon:
          value === 'sessions'
            ? MessageCircle
            : value === 'system'
              ? Activity
              : value === 'maintenance'
                ? Wrench
                : BarChart3,
        id: value,
        label: cc.sections[value],
        onSelect: () => setSection(value)
      })),
    [cc, section, setSection]
  )

  return (
    <OverlayView closeLabel={cc.close} onClose={onClose}>
      <OverlaySplitLayout>
        <OverlayNav groups={navGroups} />

        <OverlayMain>
          <header className="relative z-20 mb-4 flex items-center justify-between gap-3 max-[47.5rem]:mb-2 [-webkit-app-region:no-drag]">
            {/* Redundant on narrow — the nav dropdown already names the section. */}
            <div className="min-w-0 max-[47.5rem]:hidden">
              <h2 className="text-[length:var(--conversation-text-font-size)] font-semibold text-foreground">
                {cc.sections[section]}
              </h2>
              <p className="mt-0.5 text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
                {cc.sectionDescriptions[section]}
              </p>
            </div>
            <div className="relative z-20 flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
              {section === 'sessions' && (
                <SearchField
                  containerClassName="max-w-[40vw]"
                  onChange={next => setQuery(next)}
                  placeholder={cc.searchPlaceholder}
                  value={query}
                />
              )}
              {section === 'usage' && (
                <div className="relative z-20 [-webkit-app-region:no-drag]">
                  <SegmentedControl
                    onChange={id => setUsagePeriod(Number(id) as UsagePeriod)}
                    options={USAGE_PERIODS.map(value => ({ id: String(value), label: cc.days(value) }))}
                    value={String(usagePeriod)}
                  />
                </div>
              )}
            </div>
          </header>

          {section === 'sessions' ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              {!sessionListHasResults ? (
                <EmptyPanel description={debouncedQuery ? cc.noResults : cc.noSessions} />
              ) : (
                <ul>
                  {filteredSessions.map(session => {
                    const pinId = sessionPinId(session)
                    const pinned = pinnedSessionIds.includes(pinId)

                    return (
                      <li className="group flex items-center gap-2 py-2" key={session.id}>
                        <button
                          className="min-w-0 flex-1 text-left"
                          onClick={() => onOpenSession(session.id)}
                          type="button"
                        >
                          <div className="truncate text-[length:var(--conversation-text-font-size)] font-medium text-foreground">
                            {sessionTitle(session)}
                          </div>
                          <div className="truncate text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                            {formatTimestamp(session.last_active || session.started_at)}
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                          <RowIconButton
                            onClick={() => (pinned ? unpinSession(pinId) : pinSession(pinId))}
                            title={pinned ? cc.unpinSession : cc.pinSession}
                          >
                            {pinned ? <BookmarkFilled className="size-3.5" /> : <Bookmark className="size-3.5" />}
                          </RowIconButton>
                          <RowIconButton
                            onClick={() => void exportSession(session.id, { session, title: sessionTitle(session) })}
                            title={cc.exportSession}
                          >
                            <Download className="size-3.5" />
                          </RowIconButton>
                          <RowIconButton
                            className="hover:text-destructive"
                            onClick={() => void onDeleteSession(session.id)}
                            title={cc.deleteSession}
                          >
                            <Trash2 className="size-3.5" />
                          </RowIconButton>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          ) : section === 'usage' ? (
            <UsagePanel
              error={usageError}
              loading={usageLoading}
              onRefresh={() => void refreshUsage(usagePeriod)}
              period={usagePeriod}
              usage={usage}
            />
          ) : section === 'maintenance' ? (
            <MaintenancePanel />
          ) : (
            <div className="grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-4">
              <div className="min-w-0">
                {status ? (
                  <div className="grid min-w-0 gap-2">
                    <div className="flex items-start justify-between gap-3 max-[47.5rem]:flex-col max-[47.5rem]:gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={cn(
                              'size-2 shrink-0 rounded-full',
                              status.gateway_running ? 'bg-emerald-500' : 'bg-amber-500'
                            )}
                          />
                          <span className="text-[length:var(--conversation-text-font-size)] font-medium text-foreground">
                            {status.gateway_running ? cc.gatewayRunning : cc.gatewayStopped}
                          </span>
                        </div>
                        <div className="mt-1 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                          {cc.hermesActiveSessions(status.version, status.active_sessions)}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 whitespace-nowrap max-[47.5rem]:whitespace-normal">
                        <Button
                          disabled={systemActionBusy}
                          onClick={() => void runSystemAction('restart')}
                          size="xs"
                          variant="text"
                        >
                          {cc.restartGateway}
                        </Button>
                        <Button
                          disabled={systemActionBusy}
                          onClick={() => void runSystemAction('update')}
                          size="xs"
                          variant="textStrong"
                        >
                          {cc.updateHermes}
                        </Button>
                      </div>
                    </div>
                    {systemAction && (
                      <div className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                        {systemAction.name} ·{' '}
                        {systemAction.running
                          ? cc.actionRunning
                          : systemAction.exit_code === 0
                            ? cc.actionDone
                            : cc.actionFailed}
                      </div>
                    )}
                  </div>
                ) : systemError && !systemLoading ? (
                  <div
                    className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-[length:var(--conversation-caption-font-size)] text-destructive"
                    role="alert"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <AlertCircle className="size-3.5 shrink-0" />
                      <span className="truncate">{systemError}</span>
                    </span>
                    <Button onClick={() => void refreshSystem()} size="xs" variant="text">
                      {cc.retry}
                    </Button>
                  </div>
                ) : (
                  <PageLoader className="min-h-32" label={cc.loadingStatus} />
                )}
              </div>

              <div className="flex min-h-0 min-w-0 flex-col pt-2">
                <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="text-[0.625rem] font-medium uppercase tracking-[0.08em] text-(--ui-text-tertiary)">
                    {cc.recentLogs}
                  </span>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <ResponsiveTabs
                      align="end"
                      onChange={id => setLogFile(id as (typeof LOG_FILES)[number])}
                      tabs={LOG_FILES.map(value => ({ id: value, label: cc.logFiles[value] }))}
                      value={logFile}
                    />
                    <ResponsiveTabs
                      align="end"
                      onChange={id => setLogLevel(id as (typeof LOG_LEVELS)[number])}
                      tabs={LOG_LEVELS.map(value => ({
                        id: value,
                        label: cc.logLevels[value]
                      }))}
                      value={logLevel}
                    />
                    <SearchField
                      containerClassName="w-44"
                      onChange={next => setLogQuery(next)}
                      placeholder={cc.logSearchPlaceholder}
                      value={logQuery}
                    />
                  </div>
                  {systemError && (
                    <span className="inline-flex items-center gap-1 text-[length:var(--conversation-caption-font-size)] text-destructive">
                      <AlertCircle className="size-3.5" />
                      {systemError}
                    </span>
                  )}
                </div>
                <LogTail
                  className="min-w-0 flex-1 rounded-lg border border-(--ui-stroke-tertiary) bg-(--ui-bg-quinary)"
                  emptyLabel={cc.noLogs}
                  lines={systemLoading && logs.length === 0 ? null : visibleLogs}
                />
              </div>
            </div>
          )}
        </OverlayMain>
      </OverlaySplitLayout>
    </OverlayView>
  )
}

interface UsagePanelProps {
  error: string
  loading: boolean
  onRefresh: () => void
  period: UsagePeriod
  usage: AnalyticsResponse | null
}

function formatDailyDate(day: string, locale: string): string {
  const parsed = new Date(`${day}T00:00:00`)

  if (Number.isNaN(parsed.getTime())) {
    return day
  }

  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(parsed)
  } catch {
    return day
  }
}

export function UsagePanel({ error, loading, onRefresh, period, usage }: UsagePanelProps) {
  const { locale, t } = useI18n()
  const cc = t.commandCenter
  const daily = useMemo(() => usage?.daily ?? [], [usage])
  const totals = usage?.totals
  const byModel = useMemo(() => usage?.by_model ?? [], [usage])
  const topSkills = usage?.skills?.top_skills ?? []
  const isRefreshing = loading || (usage !== null && usage.period_days !== period)

  const dailyBars = useMemo(() => {
    const entries = daily.map(entry => {
      const uncached = entry.input_tokens || 0
      const cached = (entry.cache_read_tokens || 0) + (entry.cache_write_tokens || 0)
      const output = entry.output_tokens || 0
      const prompt = entry.prompt_tokens ?? uncached + cached
      const total = entry.total_tokens ?? prompt + output

      return {
        cached,
        day: entry.day,
        output,
        total,
        uncached
      }
    })

    const positiveTotals = entries
      .map(entry => entry.total)
      .filter(value => value > 0)
      .sort((a, b) => a - b)

    const maxTotal = positiveTotals.length > 0 ? positiveTotals[positiveTotals.length - 1] : 1
    const mid = Math.floor(positiveTotals.length / 2)

    const medianTotal =
      positiveTotals.length === 0
        ? 0
        : positiveTotals.length % 2 === 1
          ? positiveTotals[mid]
          : (positiveTotals[mid - 1] + positiveTotals[mid]) / 2

    const useSqrtScale = medianTotal > 0 && maxTotal / medianTotal > 20

    return entries.map(entry => {
      const ratio =
        entry.total <= 0 ? 0 : useSqrtScale ? Math.sqrt(entry.total) / Math.sqrt(maxTotal) : entry.total / maxTotal

      const barH = entry.total <= 0 ? 0 : Math.min(96, Math.max(3, Math.round(ratio * 96)))
      const rawSum = entry.uncached + entry.cached + entry.output
      const denom = rawSum > 0 ? rawSum : 1

      let uncachedH = entry.uncached > 0 ? Math.max(1, Math.round((entry.uncached / denom) * barH)) : 0
      let cachedH = entry.cached > 0 ? Math.max(1, Math.round((entry.cached / denom) * barH)) : 0
      let outputH = entry.output > 0 ? Math.max(1, Math.round((entry.output / denom) * barH)) : 0
      const sumH = uncachedH + cachedH + outputH

      if (sumH > 96) {
        const scale = 96 / sumH
        uncachedH = entry.uncached > 0 ? Math.max(1, Math.floor(uncachedH * scale)) : 0
        cachedH = entry.cached > 0 ? Math.max(1, Math.floor(cachedH * scale)) : 0
        outputH = entry.output > 0 ? Math.max(1, Math.floor(outputH * scale)) : 0
      }

      return {
        ...entry,
        cachedH,
        outputH,
        uncachedH
      }
    })
  }, [daily])

  const rankedModels = useMemo(() => {
    return byModel
      .map(entry => {
        const cached = (entry.cache_read_tokens ?? 0) + (entry.cache_write_tokens ?? 0)
        const uncached = entry.input_tokens || 0
        const prompt = entry.prompt_tokens ?? uncached + cached
        const output = entry.output_tokens || 0
        const total = entry.total_tokens ?? prompt + output
        const cachePct = cached > 0 && prompt > 0 ? Math.round((cached / prompt) * 100) : 0

        return {
          cachePct,
          cached,
          model: entry.model,
          total
        }
      })
      .sort((a, b) => b.total - a.total)
      .slice(0, 6)
  }, [byModel])

  if (!totals) {
    return (
      <div className="min-h-0 flex-1">
        {loading ? (
          <PageLoader className="min-h-48" label={cc.loadingUsage} />
        ) : error ? (
          <div className="flex flex-col items-start gap-3 py-4">
            <div
              className="flex w-full items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-[length:var(--conversation-caption-font-size)] text-destructive"
              role="alert"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <AlertCircle className="size-3.5 shrink-0" />
                <span className="truncate">{error}</span>
              </span>
              <Button onClick={onRefresh} size="xs" variant="text">
                {cc.retry}
              </Button>
            </div>
          </div>
        ) : (
          <EmptyPanel
            action={
              <Button onClick={onRefresh} size="xs" variant="text">
                {cc.retry}
              </Button>
            }
            description={cc.noUsage(period)}
          />
        )}
      </div>
    )
  }

  const totalCache = (totals.total_cache_read ?? 0) + (totals.total_cache_write ?? 0)
  const totalUncachedInput = totals.total_input ?? 0
  const totalPrompt = totals.total_prompt ?? totalUncachedInput + totalCache
  const totalOut = totals.total_output ?? 0
  const cacheHitPct = totalPrompt > 0 ? Math.round((totalCache / totalPrompt) * 100) : 0

  const cacheHint =
    totalPrompt > 0
      ? totalCache > 0
        ? `${cc.cacheHitRate(String(cacheHitPct))} · ${cc.uncachedInputHint(compactNumber(totalUncachedInput))}`
        : cc.uncachedInputHint(compactNumber(totalUncachedInput))
      : undefined

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pb-2" data-refreshing={isRefreshing ? 'true' : undefined}>
      {error && (
        <div
          className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-[length:var(--conversation-caption-font-size)] text-destructive"
          role="alert"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </span>
          <Button onClick={onRefresh} size="xs" variant="text">
            {cc.retry}
          </Button>
        </div>
      )}

      {isRefreshing && (
        <div
          className="flex items-center gap-1.5 text-[0.6875rem] text-(--ui-text-tertiary)"
          role="status"
        >
          <Loader2 className="size-3 animate-spin" />
          <span>{cc.refreshingUsage}</span>
        </div>
      )}

      <div className={cn('flex flex-col gap-5 transition-opacity duration-150', isRefreshing && 'opacity-60')}>
        <div className="grid grid-cols-2 gap-x-4 gap-y-4 py-2 sm:grid-cols-4">
          <UsageStat label={cc.statSessions} value={compactNumber(totals.total_sessions)} />
          <UsageStat label={cc.statApiCalls} value={compactNumber(totals.total_api_calls)} />
          <UsageStat label={cc.statTokens} value={`${compactNumber(totalPrompt)} / ${compactNumber(totalOut)}`} />
          <UsageStat hint={cacheHint} label={cc.statCached} value={compactNumber(totalCache)} />
        </div>

        <section>
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-[0.625rem] font-medium uppercase tracking-[0.08em] text-(--ui-text-tertiary)">
              {cc.dailyTokens}
            </span>
            <span className="flex flex-wrap items-center gap-3 text-[0.65rem] text-(--ui-text-tertiary)">
              <span className="inline-flex items-center gap-1">
                <span className="size-2 rounded-[1px] bg-[color:var(--dt-primary)]/60" /> {cc.uncachedInput}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-2 rounded-[1px] bg-sky-400/75" /> {cc.cachedTokens}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-2 rounded-[1px] bg-emerald-500/70" /> {cc.output}
              </span>
            </span>
          </div>
          {dailyBars.length === 0 ? (
            <div className="grid h-24 place-items-center text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
              {cc.noDailyActivity}
            </div>
          ) : (
            <>
              <div className="flex h-24 items-end gap-px">
                {dailyBars.map(entry => (
                  <Tip
                    delayDuration={80}
                    key={entry.day}
                    label={
                      <span className="flex flex-col gap-0.5 tabular-nums">
                        <span className="font-semibold">{formatDailyDate(entry.day, locale)}</span>
                        <span>
                          {cc.totalTokensLabel}: {compactNumber(entry.total)}
                        </span>
                        <span>
                          {cc.uncachedInput}: {compactNumber(entry.uncached)}
                        </span>
                        <span>
                          {cc.cachedTokens}: {compactNumber(entry.cached)}
                        </span>
                        <span>
                          {cc.output}: {compactNumber(entry.output)}
                        </span>
                      </span>
                    }
                  >
                    <div className="group relative flex h-24 min-w-0 flex-1 flex-col justify-end">
                      {entry.uncachedH > 0 && (
                        <div
                          className="w-full rounded-t-[1px] bg-[color:var(--dt-primary)]/55"
                          style={{ height: entry.uncachedH }}
                        />
                      )}
                      {entry.cachedH > 0 && (
                        <div
                          className={cn('w-full bg-sky-400/70', entry.uncachedH === 0 && 'rounded-t-[1px]')}
                          style={{ height: entry.cachedH }}
                        />
                      )}
                      {entry.outputH > 0 && (
                        <div
                          className={cn(
                            'w-full bg-emerald-500/65',
                            entry.uncachedH === 0 && entry.cachedH === 0 && 'rounded-t-[1px]'
                          )}
                          style={{ height: entry.outputH }}
                        />
                      )}
                    </div>
                  </Tip>
                ))}
              </div>
              <div className="mt-1 flex justify-between text-[0.6rem] text-(--ui-text-tertiary)">
                <span>{dailyBars[0]?.day}</span>
                <span>{dailyBars[dailyBars.length - 1]?.day}</span>
              </div>
            </>
          )}
        </section>

        <div className="grid min-h-0 gap-x-8 gap-y-5 pt-1 sm:grid-cols-2">
          <UsageList
            emptyLabel={cc.noModelUsage}
            rows={rankedModels.map(entry => ({
              badge: entry.cachePct > 0 ? cc.cachedShare(String(entry.cachePct)) : undefined,
              key: entry.model,
              label: entry.model,
              value: compactNumber(entry.total)
            }))}
            title={cc.topModels}
          />
          <UsageList
            emptyLabel={cc.noSkillActivity}
            rows={topSkills.slice(0, 6).map(entry => ({
              key: entry.skill,
              label: entry.skill,
              value: cc.actions(compactNumber(entry.total_count))
            }))}
            title={cc.topSkills}
          />
        </div>
      </div>
    </div>
  )
}

function UsageList({
  emptyLabel,
  rows,
  title
}: {
  emptyLabel: string
  rows: Array<{ badge?: string; key: string; label: string; value: string }>
  title: string
}) {
  return (
    <section className="min-w-0">
      <div className="mb-1.5 text-[0.625rem] font-medium uppercase tracking-[0.08em] text-(--ui-text-tertiary)">
        {title}
      </div>
      {rows.length === 0 ? (
        <div className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
          {emptyLabel}
        </div>
      ) : (
        <ul>
          {rows.map(row => (
            <li className="flex items-center justify-between gap-2 py-1.5" key={row.key}>
              <span className="min-w-0 truncate font-mono text-[0.7rem] text-foreground">{row.label}</span>
              <span className="flex shrink-0 items-center gap-1.5 text-[0.65rem] tabular-nums text-(--ui-text-tertiary)">
                {row.badge && (
                  <span className="rounded bg-(--ui-bg-quinary) px-1 py-0.5 text-[0.6rem] text-(--ui-text-tertiary)">
                    {row.badge}
                  </span>
                )}
                <span>{row.value}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function UsageStat({ hint, label, value }: { hint?: string; label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[0.625rem] font-medium uppercase tracking-[0.12em] text-(--ui-text-tertiary)">{label}</div>
      <div className="mt-1 truncate text-base font-semibold tracking-tight text-foreground">{value}</div>
      {hint && <div className="mt-0.5 truncate text-[0.62rem] text-(--ui-text-tertiary)">{hint}</div>}
    </div>
  )
}
