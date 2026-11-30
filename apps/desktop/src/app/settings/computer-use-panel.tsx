import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { getActionStatus, getComputerUseStatus, grantComputerUsePermissions } from '@/hermes'
import { useI18n } from '@/i18n'
import { AlertTriangle, Check, ExternalLink, Loader2, RefreshCw, X } from '@/lib/icons'
import { notify, notifyError } from '@/store/notifications'

import { Pill } from './primitives'

const COMPUTER_USE_QUERY_KEY = ['computer-use-status'] as const
const COMPUTER_USE_STALE_TIME_MS = 60_000

interface ComputerUsePanelProps {
  /** Re-read the parent toolset list after a permission/install change so the
   *  "Configured / Needs keys" pill stays in sync. */
  onConfiguredChange?: () => void
}

function tone(granted: boolean | null) {
  return granted === true ? 'primary' : 'muted'
}

function GrantIcon({ granted }: { granted: boolean | null }) {
  const Icon = granted === true ? Check : granted === false ? X : AlertTriangle

  return <Icon className="size-3" />
}

function PermissionRow({
  granted,
  grantedLabel,
  hint,
  label,
  notGrantedLabel,
  unknownLabel
}: {
  granted: boolean | null
  grantedLabel: string
  hint: string
  label: string
  notGrantedLabel: string
  unknownLabel: string
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/55 p-2.5">
      <div className="min-w-0">
        <span className="text-sm font-medium">{label}</span>
        <p className="mt-0.5 text-[0.7rem] text-muted-foreground">{hint}</p>
      </div>
      <Pill tone={tone(granted)}>
        <GrantIcon granted={granted} />
        {granted === true ? grantedLabel : granted === false ? notGrantedLabel : unknownLabel}
      </Pill>
    </div>
  )
}

/**
 * Cross-platform Computer Use preflight card.
 *
 * cua-driver runs on macOS, Windows, and Linux, but readiness differs: macOS
 * needs two TCC grants (Accessibility + Screen Recording) that attach to
 * cua-driver's own `com.trycua.driver` identity — not Hermes — and are
 * requested via `cua-driver permissions grant` (dialog attributed to
 * CuaDriver). Windows/Linux have no TCC toggles, so readiness is driver health
 * from `cua-driver doctor`. The backend folds both into one `ready` signal.
 *
 * Binary install/upgrade stays in the cua-driver provider's post-setup runner
 * below this card (the generic ToolsetConfigPanel).
 */
export function ComputerUsePanel({ onConfiguredChange }: ComputerUsePanelProps) {
  const { t } = useI18n()
  const cu = t.settings.computerUse
  const contextClient = useContext(QueryClientContext)

  const [fallbackClient] = useState<QueryClient | null>(() =>
    contextClient ? null : new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )

  const activeQueryClient =
    contextClient ?? fallbackClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })

  const [granting, setGranting] = useState(false)
  const activeRef = useRef(false)

  const {
    data: status = null,
    isError,
    isLoading: loading,
    refetch
  } = useQuery(
    {
      queryFn: async () => {
        try {
          return await getComputerUseStatus()
        } catch (err) {
          notifyError(err, cu.readStatusFailed)
          throw err
        }
      },
      queryKey: COMPUTER_USE_QUERY_KEY,
      retry: false,
      staleTime: COMPUTER_USE_STALE_TIME_MS
    },
    activeQueryClient
  )

  const refresh = useCallback(async () => {
    await refetch()
  }, [refetch])

  // eslint-disable-next-line no-restricted-syntax -- mount flag guarding an async poll loop, not an atom mirror
  useEffect(() => {
    activeRef.current = true

    return () => void (activeRef.current = false)
  }, [])

  const grant = useCallback(async () => {
    setGranting(true)

    try {
      const started = await grantComputerUsePermissions()

      if (!started.ok) {
        notifyError(new Error(cu.spawnFailed), cu.requestPermissionsFailed)

        return
      }

      notify({
        kind: 'info',
        title: cu.approveTitle,
        message: cu.approveMessage
      })

      // The driver waits for the user to flip the switch — poll until it exits.
      for (let attempt = 0; attempt < 150 && activeRef.current; attempt += 1) {
        await new Promise(resolve => window.setTimeout(resolve, 1500))

        if (!activeRef.current) {
          break
        }

        const polled = await getActionStatus(started.name, 200)
        const { upsertDesktopActionTask } = await import('@/store/activity')
        upsertDesktopActionTask(polled)

        if (!polled.running) {
          break
        }
      }

      if (activeRef.current) {
        await refresh()
        onConfiguredChange?.()
      }
    } catch (err) {
      if (activeRef.current) {
        notifyError(err, cu.requestPermissionsFailed)
      }
    } finally {
      if (activeRef.current) {
        setGranting(false)
      }
    }
  }, [cu, onConfiguredChange, refresh])

  if (loading) {
    return (
      <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        {cu.checkingStatus}
      </div>
    )
  }

  if (!status) {
    if (!isError) {
      return null
    }

    return (
      <div className="flex items-center justify-between gap-2 rounded-lg bg-background/55 px-2.5 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="size-3.5 shrink-0 text-(--ui-yellow)" />
          {cu.readStatusFailed}
        </span>
        <Button onClick={() => void refresh()} size="sm" variant="text">
          {t.common.retry}
        </Button>
      </div>
    )
  }

  if (!status.platform_supported) {
    return <p className="px-1 text-xs text-muted-foreground">{cu.platformUnsupported(status.platform)}</p>
  }

  if (!status.installed) {
    return (
      <p className="px-1 text-xs text-muted-foreground">
        {cu.installDriverHint}
        {status.can_grant ? cu.grantPermissionsHint : null}
      </p>
    )
  }

  const failingChecks = status.checks.filter(c => c.status !== 'ok')
  const platformNote = cu.platformNotes[status.platform] ?? ''

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          {status.can_grant ? (
            <p className="text-[0.72rem] text-muted-foreground">{cu.macIdentityNote}</p>
          ) : (
            <p className="text-[0.72rem] text-muted-foreground">{platformNote}</p>
          )}
          {status.version && <p className="text-[0.68rem] text-muted-foreground/80">{status.version}</p>}
        </div>
        <Button onClick={() => void refresh()} size="sm" variant="text">
          <RefreshCw className="size-3.5" />
          {cu.recheck}
        </Button>
      </div>

      {status.can_grant ? (
        <>
          <PermissionRow
            granted={status.accessibility}
            grantedLabel={cu.granted}
            hint={cu.accessibilityHint}
            label={cu.accessibilityLabel}
            notGrantedLabel={cu.notGranted}
            unknownLabel={cu.unknown}
          />
          <PermissionRow
            granted={status.screen_recording}
            grantedLabel={cu.granted}
            hint={cu.screenRecordingHint}
            label={cu.screenRecordingLabel}
            notGrantedLabel={cu.notGranted}
            unknownLabel={cu.unknown}
          />
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/55 p-2.5">
          <span className="text-sm font-medium">{cu.driverHealth}</span>
          <Pill tone={tone(status.ready)}>
            <GrantIcon granted={status.ready} />
            {status.ready === true ? cu.ready : status.ready === false ? cu.notReady : cu.unknown}
          </Pill>
        </div>
      )}

      {failingChecks.map(c => (
        <p className="px-1 text-[0.7rem] text-muted-foreground" key={c.label}>
          <AlertTriangle className="mr-1 inline size-3" />
          {c.label}: {c.message}
        </p>
      ))}

      {status.error && (
        <p className="px-1 text-[0.7rem] text-muted-foreground">
          <AlertTriangle className="mr-1 inline size-3" />
          {status.error}
        </p>
      )}

      {status.ready ? (
        <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <Check className="size-3.5" />
          {cu.readyHint}
        </div>
      ) : (
        status.can_grant && (
          <Button disabled={granting} onClick={() => void grant()} size="sm">
            {granting ? <Loader2 className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}
            {granting ? cu.waitingApproval : cu.grantPermissions}
          </Button>
        )
      )}
    </div>
  )
}
