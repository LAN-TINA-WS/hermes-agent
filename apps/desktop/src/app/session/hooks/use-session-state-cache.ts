import { useStore } from '@nanostores/react'
import { type MutableRefObject, useCallback, useEffect, useRef } from 'react'

import type { ChatMessage } from '@/lib/chat-messages'
import { preserveLocalAssistantErrors } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import { clearInFlightTurnJournal, persistInFlightTurnState } from '@/lib/inflight-turn-journal'
import { setMutableRef } from '@/lib/mutable-ref'
import { primaryGatewayProfile } from '@/store/gateway'
import { normalizeProfileKey } from '@/store/profile'
import {
  $activeSessionId,
  $busy,
  $messages,
  setActiveSessionId,
  setActiveSessionStoredIdRotation,
  setCurrentFastMode,
  setCurrentModel,
  setCurrentPersonality,
  setCurrentProvider,
  setCurrentReasoningEffort,
  setCurrentServiceTier,
  setTurnStartedAt,
  setYoloActive
} from '@/store/session'
import {
  $sessionTiles,
  clearAllSessionStates,
  clearTileRuntimeBinding,
  dropSessionState,
  publishSessionState
} from '@/store/session-states'

import type { ClientSessionState } from '../../types'
import { cleanupSessionResources } from '../cleanup-session-resources'

import { chatMessageArraysEquivalent } from './use-session-actions/utils'

interface SessionStateCacheOptions {
  activeSessionId: string | null
  busyRef: MutableRefObject<boolean>
  onEvictSessionRuntime?: (runtimeId: string, storedSessionId?: string | null) => void
  selectedStoredSessionId: string | null
  setAwaitingResponse: (awaiting: boolean) => void
  setBusy: (busy: boolean) => void
  setMessages: (messages: ChatMessage[]) => void
}

export const MAX_CACHED_IDLE_RUNTIMES = 20

function syncRuntimeMetadataToView(state: ClientSessionState, clearEmptyModel: boolean) {
  // Never wipe `$currentModel` / `$currentProvider` on same-session refreshes or
  // active optimistic turns (`state.busy === true`). Only clear stale model
  // metadata when switching focus onto an idle cached session that has no
  // recorded model/provider.
  if (state.model) {
    setCurrentModel(state.model)
  } else if (clearEmptyModel) {
    setCurrentModel('')
  }

  if (state.provider) {
    setCurrentProvider(state.provider)
  } else if (clearEmptyModel) {
    setCurrentProvider('')
  }

  setCurrentReasoningEffort(state.reasoningEffort ?? '')
  setCurrentServiceTier(state.serviceTier ?? '')
  setCurrentFastMode(state.fast ?? false)
  setYoloActive(state.yolo ?? false)
  setCurrentPersonality(state.personality ?? '')
}

function touchMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
}

export function useSessionStateCache({
  activeSessionId,
  busyRef,
  onEvictSessionRuntime,
  selectedStoredSessionId,
  setAwaitingResponse,
  setBusy,
  setMessages
}: SessionStateCacheOptions) {
  const onEvictSessionRuntimeRef = useRef(onEvictSessionRuntime)
  onEvictSessionRuntimeRef.current = onEvictSessionRuntime
  const busy = useStore($busy)
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  const selectedStoredSessionIdRef = useRef<string | null>(selectedStoredSessionId)

  // Mirror the latest prop into its ref synchronously during render — not via
  // a passive useEffect, which only fires a frame after paint and left the
  // ref pointing at the outgoing session for one commit (#59305). Guarded to
  // fire only when the PROP itself changed since the last render (the same
  // condition a `useEffect(..., [activeSessionId])` dependency array already
  // enforced) rather than unconditionally: submit.ts and use-session-actions
  // pin these refs imperatively mid-flight (e.g. to a just-resumed runtime id)
  // without updating the source atom in lockstep, and wiring.tsx re-renders
  // constantly during an active turn — an unconditional resync would silently
  // clobber that pin on the next incidental render (#54527-class regression).
  const activeSessionIdPropRef = useRef(activeSessionId)

  if (activeSessionIdPropRef.current !== activeSessionId) {
    activeSessionIdPropRef.current = activeSessionId
    activeSessionIdRef.current = activeSessionId
  }

  const selectedStoredSessionIdPropRef = useRef(selectedStoredSessionId)

  if (selectedStoredSessionIdPropRef.current !== selectedStoredSessionId) {
    selectedStoredSessionIdPropRef.current = selectedStoredSessionId
    selectedStoredSessionIdRef.current = selectedStoredSessionId
  }

  const sessionStateByRuntimeIdRef = useRef(new Map<string, ClientSessionState>())
  const runtimeIdByStoredSessionIdRef = useRef(new Map<string, string>())
  const pendingViewStateRef = useRef<{
    preserveErrors: boolean
    sessionId: string
    state: ClientSessionState
  } | null>(null)
  const viewSyncRafRef = useRef<number | null>(null)
  // Runtime id whose transcript currently occupies `$messages` — lets the
  // flush below tell a same-session refresh from a thread switch.
  const viewSessionIdRef = useRef<string | null>(null)
  // Durable storedSessionId whose messages currently occupy `$messages` — lets
  // resumeSession tell whether `$messages.get()` actually belongs to the target
  // session even if `selectedStoredSessionIdRef` already flipped before awaits.
  const messagesOwnerStoredIdRef = useRef<string | null>(null)

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    setMutableRef(busyRef, busy)
  }, [busy, busyRef])

  const ensureSessionState = useCallback(
    (sessionId: string, storedSessionId?: string | null, profile?: string | null) => {
      const normalizedProfile = profile?.trim() ? normalizeProfileKey(profile) : undefined
      const existing = sessionStateByRuntimeIdRef.current.get(sessionId)

      if (existing) {
        const storedChanged = storedSessionId !== undefined && storedSessionId !== existing.storedSessionId
        const profileChanged = normalizedProfile !== undefined && normalizedProfile !== existing.profile

        if (storedChanged || profileChanged) {
          // Stored id (e.g. auto-compression rotation) or owning profile changed.
          // Create a NEW state object rather than mutating in place —
          // updateSessionState needs the PREVIOUS state to detect transitions.
          const updated = {
            ...existing,
            ...(storedChanged ? { storedSessionId } : {}),
            ...(profileChanged ? { profile: normalizedProfile } : {})
          }

          touchMapEntry(sessionStateByRuntimeIdRef.current, sessionId, updated)

          // Drop the obsolete stored→runtime reverse mapping as soon as the id
          // rotates (e.g. auto-compression forks a continuation). Leaving the
          // stale key lets getRuntimeIdForStoredSession resolve the old stored id
          // to this runtime, which the compression route-follow logic relies on
          // being absent. The rotation signal was previously emitted centrally
          // from handleTransition (session-states.ts), but updateSessionState
          // now skips publishSessionState (and thus handleTransition) when the
          // updater is a no-op — fire it here so the route-follow effect still
          // tracks compression without needing a dummy state write.
          if (storedChanged && existing.storedSessionId && existing.storedSessionId !== storedSessionId) {
            runtimeIdByStoredSessionIdRef.current.delete(existing.storedSessionId)
            clearInFlightTurnJournal(existing.storedSessionId)

            // A rotation event needs a real next id — a null/cleared stored id
            // is a detach, not a rotation the route-follow effect should chase.
            if (storedSessionId && sessionId === $activeSessionId.get()) {
              setActiveSessionStoredIdRotation({
                nextStoredSessionId: storedSessionId,
                previousStoredSessionId: existing.storedSessionId,
                runtimeSessionId: sessionId
              })
            }
          }

          if (storedChanged && storedSessionId) {
            runtimeIdByStoredSessionIdRef.current.set(storedSessionId, sessionId)
          }
        }

        const latest = sessionStateByRuntimeIdRef.current.get(sessionId)!
        touchMapEntry(sessionStateByRuntimeIdRef.current, sessionId, latest)

        return latest
      }

      const created = createClientSessionState(storedSessionId ?? null, [], normalizedProfile)
      touchMapEntry(sessionStateByRuntimeIdRef.current, sessionId, created)

      if (storedSessionId) {
        runtimeIdByStoredSessionIdRef.current.set(storedSessionId, sessionId)
      }

      return created
    },
    []
  )

  const resetViewSync = useCallback(() => {
    // Drop any RAF-pending transcript stage so a backgrounded turn cannot
    // repaint over the chat the user just switched to (#47709 / #47743).
    pendingViewStateRef.current = null
    viewSessionIdRef.current = null
    messagesOwnerStoredIdRef.current = null

    if (viewSyncRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(viewSyncRafRef.current)
      viewSyncRafRef.current = null
    }
  }, [])

  const evictSessionRuntime = useCallback(
    (runtimeId: string, options?: { preserveStoredResources?: boolean }) => {
      const existing = sessionStateByRuntimeIdRef.current.get(runtimeId)
      const wasActiveForeground = runtimeId === activeSessionIdRef.current || runtimeId === $activeSessionId.get()
      const droppedStoredIds: string[] = []
      sessionStateByRuntimeIdRef.current.delete(runtimeId)

      if (existing?.storedSessionId) {
        if (runtimeIdByStoredSessionIdRef.current.get(existing.storedSessionId) === runtimeId) {
          runtimeIdByStoredSessionIdRef.current.delete(existing.storedSessionId)
          droppedStoredIds.push(existing.storedSessionId)
        }
      }

      for (const [storedId, mappedRuntimeId] of runtimeIdByStoredSessionIdRef.current.entries()) {
        if (mappedRuntimeId === runtimeId) {
          runtimeIdByStoredSessionIdRef.current.delete(storedId)
          droppedStoredIds.push(storedId)
        }
      }

      if (pendingViewStateRef.current?.sessionId === runtimeId) {
        pendingViewStateRef.current = null

        if (viewSyncRafRef.current !== null && typeof window !== 'undefined') {
          window.cancelAnimationFrame(viewSyncRafRef.current)
          viewSyncRafRef.current = null
        }
      }

      if (viewSessionIdRef.current === runtimeId) {
        viewSessionIdRef.current = null
      }

      // If the reclaimed/evicted runtime was the active foreground session,
      // clear foreground runtime & busy state so `isTargetSessionBusy()` does
      // not permanently fall back to stale `busyRef.current === true` and so
      // `useRouteResume` can cleanly re-resume the routed session.
      if (wasActiveForeground) {
        if (activeSessionIdRef.current === runtimeId) {
          activeSessionIdRef.current = null
        }

        if ($activeSessionId.get() === runtimeId) {
          setActiveSessionId(null)
        }

        setBusy(false)
        setMutableRef(busyRef, false)
        setAwaitingResponse(false)
        setTurnStartedAt(null)
      }

      dropSessionState(runtimeId)
      clearTileRuntimeBinding(runtimeId)
      const preservedStoredIds = options?.preserveStoredResources ? [] : droppedStoredIds
      const evictedStoredId = preservedStoredIds[0]

      cleanupSessionResources({
        clearQueuesAndDrafts: false,
        runtimeIds: [runtimeId],
        storedIds: preservedStoredIds
      })
      onEvictSessionRuntimeRef.current?.(runtimeId, evictedStoredId)
    },
    [busyRef, setAwaitingResponse, setBusy]
  )

  const pruneIdleSessionRuntimes = useCallback(
    (protectedRuntimeId?: string | null) => {
      const cache = sessionStateByRuntimeIdRef.current

      if (cache.size <= MAX_CACHED_IDLE_RUNTIMES) {
        return
      }

      const activeId = activeSessionIdRef.current
      const storeActiveId = $activeSessionId.get()
      const tiledRuntimeIds = new Set<string>()

      for (const tile of $sessionTiles.get()) {
        if (tile.runtimeId) {
          tiledRuntimeIds.add(tile.runtimeId)
        }
      }

      const evictable: string[] = []
      let idleCount = 0

      for (const [runtimeId, state] of cache.entries()) {
        if (
          runtimeId === activeId ||
          runtimeId === storeActiveId ||
          tiledRuntimeIds.has(runtimeId) ||
          state.busy ||
          state.awaitingResponse ||
          state.needsInput
        ) {
          continue
        }

        idleCount += 1

        if (runtimeId !== protectedRuntimeId) {
          evictable.push(runtimeId)
        }
      }

      const overflow = Math.min(evictable.length, idleCount - MAX_CACHED_IDLE_RUNTIMES)

      for (let i = 0; i < overflow; i += 1) {
        evictSessionRuntime(evictable[i], { preserveStoredResources: true })
      }
    },
    [evictSessionRuntime]
  )

  const clearSessionStateCache = useCallback(
    (profile?: string | null) => {
      if (profile) {
        const targetProfile = normalizeProfileKey(profile)
        const primaryProfile = normalizeProfileKey(primaryGatewayProfile())
        const matchingRuntimeIds: string[] = []

        for (const [runtimeId, state] of sessionStateByRuntimeIdRef.current.entries()) {
          const stateProfile = state.profile ? normalizeProfileKey(state.profile) : primaryProfile

          if (stateProfile === targetProfile) {
            matchingRuntimeIds.push(runtimeId)
          }
        }

        if (activeSessionIdRef.current && matchingRuntimeIds.includes(activeSessionIdRef.current)) {
          resetViewSync()
        }

        for (const runtimeId of matchingRuntimeIds) {
          evictSessionRuntime(runtimeId)
        }

        return
      }

      const runtimeIds = [...sessionStateByRuntimeIdRef.current.keys()]
      const storedIds = [...runtimeIdByStoredSessionIdRef.current.keys()]

      resetViewSync()
      sessionStateByRuntimeIdRef.current.clear()
      runtimeIdByStoredSessionIdRef.current.clear()
      clearAllSessionStates()
      cleanupSessionResources({ runtimeIds })

      for (const runtimeId of runtimeIds) {
        onEvictSessionRuntimeRef.current?.(runtimeId, undefined)
      }

      for (const storedId of storedIds) {
        onEvictSessionRuntimeRef.current?.('', storedId)
      }
    },
    [evictSessionRuntime, resetViewSync]
  )

  const flushPendingViewState = useCallback(() => {
    const pending = pendingViewStateRef.current
    pendingViewStateRef.current = null

    if (!pending || pending.sessionId !== activeSessionIdRef.current) {
      return
    }

    // `preserveLocalAssistantErrors` always returns a fresh array, so publishing
    // it unconditionally puts a new `$messages` reference on the store every
    // flush — including the periodic `session.info` heartbeats that don't touch
    // the transcript. That churns ChatView → runtimeMessageRepository → the
    // assistant-ui runtime → the virtualizer, which re-measures and visibly
    // jerks the scroll position while the user is reading. Skip the publish when
    // the merged result is content-equivalent to what's already on screen.
    // Deep comparison (not just reference equality) is needed because the warm
    // resume path's `reconcileAuthoritativeMessages` creates new message objects
    // via `toChatMessages` even when the content hasn't changed — reference
    // equality would fail and cause a redundant second paint (the "warm resume
    // jitter" bug).
    const currentMessages = $messages.get()

    if (pending.state.messages !== currentMessages) {
      // On a thread switch `$messages` still holds the *previous* thread, so
      // preserving its local errors would graft that thread's failed turn (e.g.
      // an out-of-funds error) onto this one — then cascade it everywhere as the
      // polluted view becomes the next switch's baseline. Only carry errors
      // across a same-session authoritative reconcile/refresh; live streaming
      // delta flushes already mutate the active runtime's own `messages[]`
      // incrementally and skip the O(N²) error-preservation scan.
      const nextMessages =
        pending.preserveErrors && viewSessionIdRef.current === pending.sessionId
          ? preserveLocalAssistantErrors(pending.state.messages, currentMessages)
          : pending.state.messages

      if (!chatMessageArraysEquivalent(nextMessages, currentMessages)) {
        setMessages(nextMessages)
      }
    }

    const clearEmptyModel = viewSessionIdRef.current !== pending.sessionId && !pending.state.busy
    viewSessionIdRef.current = pending.sessionId
    messagesOwnerStoredIdRef.current = pending.state.storedSessionId ?? null

    syncRuntimeMetadataToView(pending.state, clearEmptyModel)
    setBusy(pending.state.busy)
    setMutableRef(busyRef, pending.state.busy)
    setAwaitingResponse(pending.state.awaitingResponse)
    // Mirror the focused session's per-session turn clock into the global
    // atom the statusbar timer reads. Keeps a backgrounded turn's elapsed
    // time intact on focus instead of zeroing it (the "timer restarts" bug).
    setTurnStartedAt(pending.state.turnStartedAt)
  }, [busyRef, setAwaitingResponse, setBusy, setMessages])

  const syncSessionStateToView = useCallback(
    (sessionId: string, state: ClientSessionState, immediate = false, preserveErrors = true) => {
      // Only the currently-viewed session may stage into the shared `$messages`
      // view. A background session (e.g. one still busy and emitting stream /
      // error updates after the user toggled away) must update its own cache
      // entry but never the view — otherwise its messages clobber the
      // foreground transcript and appear to "bleed" into every other session.
      // The flush below also re-checks the active id, but staging here is what
      // prevents a background write from overwriting an already-pending
      // foreground write within the same animation frame (only one RAF is
      // scheduled, so the last `pendingViewStateRef` writer would otherwise win).
      if (sessionId !== activeSessionIdRef.current) {
        return
      }

      const clearEmptyModel = viewSessionIdRef.current !== sessionId && !state.busy
      syncRuntimeMetadataToView(state, clearEmptyModel)
      const prevPending = pendingViewStateRef.current

      pendingViewStateRef.current = {
        preserveErrors: preserveErrors || (prevPending?.sessionId === sessionId ? prevPending.preserveErrors : false),
        sessionId,
        state
      }

      // Terminal / attention transitions (turn finished, error, or the agent is
      // now waiting on the user) — and explicit/cross-session switches — MUST
      // reach the view immediately. Electron throttles `requestAnimationFrame`
      // to ~0 while the window is backgrounded, occluded, or unfocused, so an
      // RAF-deferred flush can be stranded in `pendingViewStateRef` indefinitely
      // — that's the "new chat stuck on Thinking until I refocus / F5" bug.
      // Plain same-session busy heartbeats stay RAF-batched.
      const isSessionSwitch = viewSessionIdRef.current !== null && viewSessionIdRef.current !== sessionId
      const isCriticalTransition = !state.busy || state.needsInput || immediate || isSessionSwitch

      if (isCriticalTransition) {
        if (viewSyncRafRef.current !== null && typeof window !== 'undefined') {
          window.cancelAnimationFrame(viewSyncRafRef.current)
          viewSyncRafRef.current = null
        }

        flushPendingViewState()

        return
      }

      if (viewSyncRafRef.current !== null) {
        return
      }

      if (typeof window === 'undefined') {
        flushPendingViewState()

        return
      }

      viewSyncRafRef.current = window.requestAnimationFrame(() => {
        viewSyncRafRef.current = null
        flushPendingViewState()
      })
    },
    [flushPendingViewState]
  )

  useEffect(
    () => () => {
      if (viewSyncRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(viewSyncRafRef.current)
        viewSyncRafRef.current = null
      }
    },
    []
  )

  const updateSessionState = useCallback(
    (
      sessionId: string,
      updater: (state: ClientSessionState) => ClientSessionState,
      storedSessionId?: string | null,
      profile?: string | null
    ) => {
      const prevBeforeEnsure = sessionStateByRuntimeIdRef.current.get(sessionId)
      const previous = ensureSessionState(sessionId, storedSessionId, profile)
      // Give the updater the raw previous state so it can return the same
      // reference when nothing changed (the caller sees a no-op). Previously
      // the param was always a fresh spread, so every call looked like a
      // change — including periodic ~1/s session.info heartbeats that churn
      // $sessionStates and its computed atoms on every tick.
      const next = updater(previous)

      // If the updater returned the same reference, nothing changed for this
      // session — skip the store write, publishSessionState, and view sync,
      // unless ensureSessionState newly stamped or updated `profile`.
      if (next === previous) {
        if (previous.profile !== prevBeforeEnsure?.profile) {
          publishSessionState(sessionId, previous)
        }

        return previous
      }

      touchMapEntry(sessionStateByRuntimeIdRef.current, sessionId, next)
      // Crash-survivable turn progress: journal the running turn's visible
      // tail (throttled localStorage write; cleared the moment the turn
      // settles) so a renderer/app death mid-turn can be recovered on resume.
      persistInFlightTurnState(next)
      // Publishing to $sessionStates automatically fires transition side-effects
      // (watchdog, settle grace, unread marker, compression id rotation) inside
      // publishSessionState — no manual transition call needed.
      publishSessionState(sessionId, next)

      const isLiveStreamDelta =
        previous.busy &&
        next.busy &&
        next.streamId !== null &&
        previous.streamId === next.streamId &&
        next.messages !== previous.messages &&
        next.messages.length >= previous.messages.length

      syncSessionStateToView(sessionId, next, false, !isLiveStreamDelta)
      pruneIdleSessionRuntimes(sessionId)

      return next
    },
    [ensureSessionState, pruneIdleSessionRuntimes, syncSessionStateToView]
  )

  const getRuntimeIdForStoredSession = useCallback((storedSessionId: string): string | null => {
    const runtimeId = runtimeIdByStoredSessionIdRef.current.get(storedSessionId)

    if (!runtimeId) {
      return null
    }

    const runtimeState = sessionStateByRuntimeIdRef.current.get(runtimeId)

    return runtimeState?.storedSessionId === storedSessionId ? runtimeId : null
  }, [])

  return {
    activeSessionIdRef,
    clearSessionStateCache,
    ensureSessionState,
    evictSessionRuntime,
    getRuntimeIdForStoredSession,
    messagesOwnerStoredIdRef,
    resetViewSync,
    runtimeIdByStoredSessionIdRef,
    selectedStoredSessionIdRef,
    sessionStateByRuntimeIdRef,
    syncSessionStateToView,
    updateSessionState
  }
}
