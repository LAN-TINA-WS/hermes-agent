import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { useCallback, useContext, useState } from 'react'

import { Button } from '@/components/ui/button'
import { getTerminalBackends, selectTerminalBackend } from '@/hermes'
import { useI18n } from '@/i18n'
import { localizeTerminalBackend } from '@/i18n/catalogs'
import { AlertTriangle, Check, Loader2, RefreshCw } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { notify, notifyError } from '@/store/notifications'
import type { TerminalBackendInfo, TerminalBackendsResponse } from '@/types/hermes'

import { invalidateHermesConfig } from '../hooks/use-config-record'

import { Pill } from './primitives'

const TERMINAL_BACKENDS_QUERY_KEY = ['terminal-backends'] as const
const TERMINAL_BACKENDS_STALE_TIME_MS = 60_000

interface TerminalBackendPanelProps {
  /** Re-read the parent toolset list after a backend change so any derived
   *  pills stay in sync. */
  onConfiguredChange?: () => void
}

function StatusPill({ backend }: { backend: TerminalBackendInfo }) {
  const { t } = useI18n()
  const copy = t.settings.toolsets.terminalBackend

  if (backend.status === 'ready') {
    return (
      <Pill tone="primary">
        <Check className="size-3" />
        {copy.ready}
      </Pill>
    )
  }

  return (
    <Pill tone="muted">
      <AlertTriangle className="size-3" />
      {backend.status === 'needs_setup' ? copy.needsSetup : copy.unavailable}
    </Pill>
  )
}

/**
 * Terminal execution backend picker — the Capabilities-tab counterpart of the
 * `terminal.backend` config enum. Each backend row carries a live health probe
 * (Docker daemon reachable, SSH host configured, Modal/Daytona credentials
 * present) so users see Ready / Needs-setup guidance instead of a bare
 * dropdown. Selecting a needs-setup backend is allowed — the row shows what's
 * missing rather than blocking, matching the CLI configurator.
 */
export function TerminalBackendPanel({ onConfiguredChange }: TerminalBackendPanelProps) {
  const { locale, t } = useI18n()
  const copy = t.settings.toolsets.terminalBackend
  const contextClient = useContext(QueryClientContext)

  const [fallbackClient] = useState<QueryClient | null>(() =>
    contextClient ? null : new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )

  const activeQueryClient =
    contextClient ?? fallbackClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })

  const [selecting, setSelecting] = useState<string | null>(null)

  const {
    data = null,
    isError,
    isFetching,
    isLoading,
    refetch
  } = useQuery(
    {
      queryFn: async () => {
        try {
          return await getTerminalBackends()
        } catch (err) {
          notifyError(err, copy.failedLoad)
          throw err
        }
      },
      queryKey: TERMINAL_BACKENDS_QUERY_KEY,
      retry: false,
      staleTime: TERMINAL_BACKENDS_STALE_TIME_MS
    },
    activeQueryClient
  )

  const loading = isLoading || isFetching

  const refresh = useCallback(async () => {
    await refetch()
  }, [refetch])

  async function handleSelect(backend: TerminalBackendInfo) {
    if (backend.active || selecting) {
      return
    }

    const localized = localizeTerminalBackend(
      backend.name,
      { label: backend.label, description: backend.description, detail: backend.detail },
      locale
    )

    setSelecting(backend.name)

    try {
      await selectTerminalBackend(backend.name)
      // Mirror the backend write locally in the query cache so the active
      // highlight tracks the new selection without a refetch (probes are
      // unchanged by a select), and invalidate HERMES_CONFIG_KEY so Settings'
      // `terminal.backend` stays in sync.
      activeQueryClient.setQueryData<TerminalBackendsResponse>(TERMINAL_BACKENDS_QUERY_KEY, current =>
        current
          ? {
              ...current,
              active: backend.name,
              backends: current.backends.map(b => ({ ...b, active: b.name === backend.name }))
            }
          : current
      )
      void invalidateHermesConfig()
      notify({ kind: 'success', title: copy.selectedTitle, message: copy.selectedMessage(localized.label) })
      onConfiguredChange?.()
    } catch (err) {
      notifyError(err, copy.failedSelect(localized.label))
    } finally {
      setSelecting(null)
    }
  }

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        {copy.loading}
      </div>
    )
  }

  if (!data) {
    if (!isError) {
      return null
    }

    return (
      <div className="flex items-center justify-between gap-2 rounded-lg bg-background/55 px-2.5 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="size-3.5 shrink-0 text-(--ui-yellow)" />
          {copy.failedLoad}
        </span>
        <Button onClick={() => void refresh()} size="sm" variant="text">
          {t.common.retry}
        </Button>
      </div>
    )
  }

  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-2 px-0.5">
        <span className="text-[0.72rem] font-medium">{copy.sectionTitle}</span>
        <Button disabled={loading} onClick={() => void refresh()} size="sm" variant="text">
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
        </Button>
      </div>
      <div className="grid gap-1">
        {data.backends.map(backend => {
          const localized = localizeTerminalBackend(
            backend.name,
            { label: backend.label, description: backend.description, detail: backend.detail },
            locale
          )

          return (
            <button
              aria-pressed={backend.active}
              className={cn(
                'grid gap-0.5 rounded-lg border px-2.5 py-2 text-left transition',
                backend.active
                  ? 'border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)'
                  : 'border-transparent bg-background/55 hover:bg-accent/40'
              )}
              disabled={selecting !== null}
              key={backend.name}
              onClick={() => void handleSelect(backend)}
              type="button"
            >
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium">{localized.label}</span>
                <StatusPill backend={backend} />
                {backend.active && (
                  <Pill tone="primary">
                    <Check className="size-3" />
                    {copy.inUse}
                  </Pill>
                )}
                {selecting === backend.name && <Loader2 className="size-3 animate-spin" />}
              </span>
              <span className="text-[0.68rem] text-muted-foreground">{localized.description}</span>
              {backend.status !== 'ready' && localized.detail && (
                <span className="flex items-start gap-1 text-[0.68rem] text-(--ui-yellow)">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                  {localized.detail}
                  {backend.active && ` ${copy.needsSetupHint}`}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
