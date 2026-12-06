import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $changeEventsAvailable, $cronChangeTick, $sessionsChangeTick } from '@/store/live-sync'
import { $onBattery, batteryPollInterval } from '@/store/power'
import { normalizeProfileKey, refreshActiveProfile } from '@/store/profile'
import { $activeSessionId, $currentCwd, setCurrentCwd } from '@/store/session'
import {
  $sessionStates,
  publishSessionState,
  SESSION_WATCHDOG_TIMEOUT_MS,
  sessionTileDelegate,
  setSessionStalled
} from '@/store/session-states'
import { setSessionWaitStatus } from '@/store/wait-status'

import type { GatewayRequester } from '../types'

// Cron sessions are written by a background scheduler tick, messaging turns by
// the background gateway (Telegram, WeChat, Discord, …) — neither signals the
// desktop websocket directly. Backends with the change watcher broadcast
// `cron.changed` / `sessions.changed` when those on-disk writes land, so the
// timers below become slow safety-net backstops; against an older backend
// (no `change_events` on gateway.ready) they stay at the legacy cadence.
const CRON_POLL_INTERVAL_MS = 30_000
const CRON_BACKSTOP_INTERVAL_MS = 5 * 60_000
const MESSAGING_POLL_INTERVAL_MS = 10_000
const ACTIVE_MESSAGING_SESSION_POLL_INTERVAL_MS = 5_000
const ACTIVE_MESSAGING_SESSION_BACKSTOP_INTERVAL_MS = 30_000
// Match the TUI's live-session refresh cadence. Auto-compression can rotate a
// stored session id while its turn keeps running; until the next snapshot the
// sidebar row points at the new id while the renderer still knows the old one.
// A 15s cadence made that healthy transition look finished long enough to be
// alarming (and clicking the row appeared to "fix" it by touching the live
// session). This snapshot is small and already polled at 1.5s by the TUI.
const LIVE_SESSION_STATUS_POLL_INTERVAL_MS = 1_500
// With change events the snapshot re-pulls on every sessions.changed tick, so
// the interval only covers the degraded-socket edge the stream can't replay
// (see rehydrateLiveSessionStatuses) — 30s is plenty for that.
const LIVE_SESSION_STATUS_BACKSTOP_INTERVAL_MS = 30_000
// Coalesce tick-driven sidebar list refreshes: sessions.changed fires (floored
// to 2s server-side) on every state.db write during a streaming turn, and the
// full list refresh is heavier than the active_list snapshot. Trailing-edge
// scheduled, so the burst's last write always lands.
const SESSIONS_LIST_TICK_GAP_MS = 10_000
const LIVE_STATUS_TICK_GAP_MS = 10_000
const VISIBILITY_RESTORE_MIN_GAP_MS = 15_000

interface LiveSessionStatusItem {
  id?: string
  last_active?: number
  session_key?: string
  status?: 'idle' | 'starting' | 'waiting' | 'working'
}

interface LiveSessionStatusResponse {
  sessions?: LiveSessionStatusItem[]
}

// Runtime ids this poll has seen live, per gateway profile. A profile only
// ever reaps what its OWN snapshot previously reported: background profiles are
// served by different gateways and never appear in this profile's active_list,
// so an unscoped reap would dark out every other profile's running rows.
const liveRuntimeIdsByProfile = new Map<string, Set<string>>()

/** Restore sidebar liveness after a renderer/backend reconnect. Stream events
 * normally own these states, but events emitted while Desktop was disconnected
 * cannot be replayed. `session.active_list` is the authoritative in-memory
 * snapshot and does not resume, focus, or otherwise mutate a chat.
 *
 * The snapshot is authoritative about ABSENCE too. A turn that ends while the
 * websocket is degraded — a remote gateway over a flaky link, a reconnect, a
 * profile swap — drops out of `_sessions` without Desktop ever seeing the
 * `running: false` edge, so the row keeps spinning and the busy→idle transition
 * that paints the green "your turn" dot never fires. Reaping runtimes that
 * vanish between polls restores both. */
export type RehydrateSessionUpdater = (
  runtimeId: string,
  updater: (state: ClientSessionState) => ClientSessionState,
  storedSessionId?: string | null,
  profile?: string | null
) => ClientSessionState

export function rehydrateLiveSessionStatuses(
  response: LiveSessionStatusResponse,
  nowMs = Date.now(),
  profileKey = 'default',
  updateSession?: RehydrateSessionUpdater
): void {
  const normalizedProfile = normalizeProfileKey(profileKey)
  const seen = new Set<string>()
  const writer: RehydrateSessionUpdater | undefined = updateSession ?? sessionTileDelegate()?.updateSession

  const applyUpdate = (
    runtimeSessionId: string,
    updater: (state: ClientSessionState) => ClientSessionState,
    storedSessionId?: string | null,
    profile?: string | null
  ) => {
    if (writer) {
      writer(runtimeSessionId, updater, storedSessionId, profile)

      return
    }

    const existing = $sessionStates.get()[runtimeSessionId]
    const base = existing ?? createClientSessionState(storedSessionId ?? null, [], profile ?? undefined)
    const next = updater(base)

    if (!existing || next !== existing) {
      publishSessionState(runtimeSessionId, next)
    }
  }

  for (const session of response.sessions ?? []) {
    const runtimeSessionId = session.id?.trim()
    const storedSessionId = session.session_key?.trim()
    const needsInput = session.status === 'waiting'
    const working = session.status === 'working' || needsInput

    if (!runtimeSessionId || !storedSessionId) {
      continue
    }

    seen.add(runtimeSessionId)

    const knownInStore = Boolean($sessionStates.get()[runtimeSessionId])

    // Avoid re-arming the watchdog on every poll. Route through
    // `updateSessionState` (when mounted) so `sessionStateByRuntimeIdRef`,
    // `$sessionStates`, and the foreground view never diverge; return the same
    // state reference when unchanged so no publish fires.
    applyUpdate(
      runtimeSessionId,
      existing => {
        const hasStaleIdleTurn =
          !working && (existing.awaitingResponse || existing.streamId !== null || existing.turnStartedAt !== null)

        if (
          knownInStore &&
          existing.storedSessionId === storedSessionId &&
          existing.busy === working &&
          existing.needsInput === needsInput &&
          existing.profile === normalizedProfile &&
          !hasStaleIdleTurn
        ) {
          return existing
        }

        return {
          ...existing,
          busy: working,
          needsInput,
          profile: normalizedProfile,
          storedSessionId,
          ...(!working
            ? {
                awaitingResponse: false,
                streamId: null,
                turnStartedAt: null
              }
            : {})
        }
      },
      storedSessionId,
      normalizedProfile
    )

    if (!working) {
      setSessionStalled(storedSessionId, false)
      setSessionWaitStatus(runtimeSessionId, null)

      continue
    }

    const lastActiveMs = Number(session.last_active) * 1000

    const isQuiet =
      session.status === 'working' &&
      Number.isFinite(lastActiveMs) &&
      lastActiveMs > 0 &&
      nowMs - lastActiveMs >= SESSION_WATCHDOG_TIMEOUT_MS

    setSessionStalled(storedSessionId, isQuiet)
  }

  // A runtime this profile's snapshot reported live LAST poll but not this one
  // has ended: the gateway reaps a session out of `_sessions` when its turn
  // completes and its transport goes away. Settle it through the normal cache
  // write path so `sessionStateByRuntimeIdRef`, `$sessionStates`, and
  // foreground flags all agree — clearing the spinner AND marking the row
  // unread ("your turn") without stale-ref resurrection. Only ids this profile
  // previously saw are eligible, so another profile's live rows are untouched.
  const previouslyLive = liveRuntimeIdsByProfile.get(profileKey)

  if (previouslyLive) {
    for (const runtimeSessionId of previouslyLive) {
      if (seen.has(runtimeSessionId)) {
        continue
      }

      const existing = $sessionStates.get()[runtimeSessionId]

      if (existing?.busy || existing?.needsInput) {
        applyUpdate(
          runtimeSessionId,
          current => {
            if (
              !current.busy &&
              !current.needsInput &&
              !current.awaitingResponse &&
              current.streamId === null &&
              current.turnStartedAt === null
            ) {
              return current
            }

            return {
              ...current,
              awaitingResponse: false,
              busy: false,
              needsInput: false,
              streamId: null,
              turnStartedAt: null
            }
          },
          existing.storedSessionId,
          existing.profile
        )
        setSessionWaitStatus(runtimeSessionId, null)
      }
    }
  }

  liveRuntimeIdsByProfile.set(profileKey, seen)
}

/** Forget every profile's live-runtime bookkeeping. A gateway wipe already
 *  drops the session states these ids point at, so a carried-over set would
 *  only reap runtimes that no longer exist. */
export function resetLiveRuntimeTracking(): void {
  liveRuntimeIdsByProfile.clear()
}

interface BackgroundSyncParams {
  activeGatewayProfile: string
  activeIsMessaging: boolean
  activeSessionId: null | string
  freshDraftReady: boolean
  gatewayState: string
  refreshActiveMessagingTranscript: () => Promise<unknown> | unknown
  refreshCronJobs: () => Promise<unknown> | unknown
  refreshCurrentModel: (force?: boolean) => Promise<unknown> | unknown
  refreshHermesConfig: () => Promise<unknown> | unknown
  refreshMessagingSessions: () => Promise<unknown> | unknown
  refreshSessions: () => Promise<unknown> | unknown
  requestGateway: GatewayRequester
  updateSessionState?: RehydrateSessionUpdater
}

/** Poll a callback while the tab is visible, on `intervalMs`; re-checks on tab
 *  re-focus. On battery the cadence stretches (see store/power) — these are
 *  safety-net refreshes, not the live path, so they're the right thing to slow
 *  when the machine is spending its charge. Returns nothing — meant to live
 *  inside an effect. */
function visiblePoll(intervalMs: number, tick: () => void, minGapMs = VISIBILITY_RESTORE_MIN_GAP_MS): () => void {
  let lastRunAt = Date.now()

  const runInterval = () => {
    if (document.visibilityState === 'visible') {
      lastRunAt = Date.now()
      tick()
    }
  }

  const onVisibilityChange = () => {
    if (document.visibilityState !== 'visible') {
      return
    }

    const now = Date.now()

    if (now - lastRunAt < minGapMs) {
      return
    }

    lastRunAt = now
    tick()
  }

  let intervalId = window.setInterval(runInterval, batteryPollInterval(intervalMs, $onBattery.get()))

  const unsubscribeBattery = $onBattery.listen(onBattery => {
    window.clearInterval(intervalId)
    intervalId = window.setInterval(runInterval, batteryPollInterval(intervalMs, onBattery))
  })

  document.addEventListener('visibilitychange', onVisibilityChange)

  return () => {
    unsubscribeBattery()
    window.clearInterval(intervalId)
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}

/**
 * Keeps app data live while the gateway is open: an on-connect reseed (model /
 * profile / sessions + relative-cwd resolution), the cron / messaging /
 * open-transcript visibility polls, and the fresh-draft model/config reseed.
 * All the "the desktop websocket won't tell us, so poll" logic in one place.
 */
export function useBackgroundSync({
  activeGatewayProfile,
  activeIsMessaging,
  activeSessionId,
  freshDraftReady,
  gatewayState,
  refreshActiveMessagingTranscript,
  refreshCronJobs,
  refreshCurrentModel,
  refreshHermesConfig,
  refreshMessagingSessions,
  refreshSessions,
  requestGateway,
  updateSessionState
}: BackgroundSyncParams): void {
  const changeEventsAvailable = useStore($changeEventsAvailable)

  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    void refreshCurrentModel()
    void refreshActiveProfile()
    void refreshSessions()

    // A RELATIVE workspace cwd (config `terminal.cwd: .`) renders as "." in the
    // file tree header — resolve it to the backend's absolute path once.
    // Session runtime info still overrides later, and never while a session is
    // active.
    const cwd = $currentCwd.get().trim()

    if (!$activeSessionId.get() && cwd && !/^(\/|[A-Za-z]:[\\/])/.test(cwd)) {
      void requestGateway<{ cwd?: string }>('config.get', { key: 'project', cwd })
        .then(info => {
          if (info.cwd && !$activeSessionId.get()) {
            setCurrentCwd(info.cwd)
          }
        })
        .catch(() => undefined)
    }
  }, [gatewayState, refreshCurrentModel, refreshSessions, requestGateway])

  // A reconnect loses renderer-only working/attention atoms while the backend
  // keeps the actual turns alive. Re-seed from the gateway's in-memory session
  // registry immediately, then re-pull on sessions.changed (throttled to >=10s
  // between ticks so 2s streaming DB writes don't hammer session.active_list);
  // a slow visible poll remains as the backstop for degraded-socket edges.
  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    let cancelled = false
    let inFlight = false
    let pending = false
    let lastLiveStatusAt = 0
    let tickTimer: null | number = null

    const refreshLiveStatuses = async () => {
      if (inFlight) {
        pending = true

        return
      }

      inFlight = true

      try {
        do {
          pending = false
          const response = await requestGateway<LiveSessionStatusResponse>('session.active_list', {})

          if (!cancelled) {
            rehydrateLiveSessionStatuses(response, Date.now(), activeGatewayProfile, updateSessionState)
          }
        } while (!cancelled && pending)
      } catch {
        // Older gateways may not expose session.active_list. Live stream events
        // still work as before; leave the current sidebar state untouched.
      } finally {
        inFlight = false
        lastLiveStatusAt = Date.now()
      }
    }

    const scheduleTickRefresh = () => {
      if (inFlight) {
        // Queue a single trailing drain on the already-running RPC without
        // waiting for a new timer — preserves coalescing under slow RPCs.
        void refreshLiveStatuses()

        return
      }

      const since = Date.now() - lastLiveStatusAt

      if (since >= LIVE_STATUS_TICK_GAP_MS) {
        if (tickTimer !== null) {
          window.clearTimeout(tickTimer)
          tickTimer = null
        }

        void refreshLiveStatuses()
      } else if (tickTimer === null) {
        tickTimer = window.setTimeout(() => {
          tickTimer = null

          if (!cancelled) {
            void refreshLiveStatuses()
          }
        }, LIVE_STATUS_TICK_GAP_MS - since)
      }
    }

    const dispose = visiblePoll(
      changeEventsAvailable ? LIVE_SESSION_STATUS_BACKSTOP_INTERVAL_MS : LIVE_SESSION_STATUS_POLL_INTERVAL_MS,
      () => void refreshLiveStatuses()
    )

    const unsubscribeTick = $sessionsChangeTick.listen(scheduleTickRefresh)

    void refreshLiveStatuses()

    return () => {
      cancelled = true
      unsubscribeTick()

      if (tickTimer !== null) {
        window.clearTimeout(tickTimer)
      }

      dispose()
    }
  }, [activeGatewayProfile, changeEventsAvailable, gatewayState, requestGateway, updateSessionState])

  // sessions.changed also means the *stored* list may have new rows (a cron
  // run's session, an inbound messaging turn creating a thread). The full list
  // refresh is heavier than the active_list snapshot, so trail it on a gap
  // instead of firing per tick. Direct atom subscription: the throttle state
  // lives in the effect closure, not in refs synced from renders.
  useEffect(() => {
    if (gatewayState !== 'open' || !changeEventsAvailable) {
      return
    }

    let lastRunAt = 0
    let timer: null | number = null

    const run = () => {
      lastRunAt = Date.now()
      void refreshSessions()
    }

    const unsubscribe = $sessionsChangeTick.listen(() => {
      const since = Date.now() - lastRunAt

      if (since >= SESSIONS_LIST_TICK_GAP_MS) {
        run()
      } else if (timer === null) {
        timer = window.setTimeout(() => {
          timer = null
          run()
        }, SESSIONS_LIST_TICK_GAP_MS - since)
      }
    })

    return () => {
      unsubscribe()

      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [changeEventsAvailable, gatewayState, refreshSessions])

  // Keep the cron-jobs section live without a user action (scheduler ticks in
  // the background). Subscribe to $cronChangeTick inside the effect so cron
  // ticks never tear down and recreate the visiblePoll interval.
  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    const dispose = visiblePoll(
      changeEventsAvailable ? CRON_BACKSTOP_INTERVAL_MS : CRON_POLL_INTERVAL_MS,
      () => void refreshCronJobs()
    )

    const unsubscribeCron = $cronChangeTick.listen(() => void refreshCronJobs())

    return () => {
      unsubscribeCron()
      dispose()
    }
  }, [changeEventsAvailable, gatewayState, refreshCronJobs])

  // Only the open messaging transcript needs its own cadence — local chats are
  // live over the websocket already. sessions.changed re-pulls it via an
  // independent atom listener; the visible poll is the backstop.
  useEffect(() => {
    if (gatewayState !== 'open' || !activeIsMessaging) {
      return
    }

    const dispose = visiblePoll(
      changeEventsAvailable ? ACTIVE_MESSAGING_SESSION_BACKSTOP_INTERVAL_MS : ACTIVE_MESSAGING_SESSION_POLL_INTERVAL_MS,
      () => void refreshActiveMessagingTranscript()
    )

    const unsubscribeTick = $sessionsChangeTick.listen(() => void refreshActiveMessagingTranscript())

    void refreshActiveMessagingTranscript()

    return () => {
      unsubscribeTick()
      dispose()
    }
  }, [activeIsMessaging, changeEventsAvailable, gatewayState, refreshActiveMessagingTranscript])

  // Messaging session lists against an older backend: no sessions.changed, so
  // keep the legacy visible poll. (Event-capable backends fold this into the
  // trailing sessions.changed refresh above.)
  useEffect(() => {
    if (gatewayState !== 'open' || changeEventsAvailable) {
      return
    }

    return visiblePoll(MESSAGING_POLL_INTERVAL_MS, () => void refreshMessagingSessions())
  }, [changeEventsAvailable, gatewayState, refreshMessagingSessions])

  // A fresh new-session draft (gateway open, no active session) re-pulls the
  // model + config so the composer pill reflects the profile default.
  useEffect(() => {
    if (gatewayState === 'open' && !activeSessionId && freshDraftReady) {
      void refreshCurrentModel()
      void refreshHermesConfig()
    }
  }, [activeSessionId, freshDraftReady, gatewayState, refreshCurrentModel, refreshHermesConfig])
}
