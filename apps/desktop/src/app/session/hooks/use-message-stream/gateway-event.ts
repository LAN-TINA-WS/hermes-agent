import type { BillingBlock } from '@hermes/shared'
import type { HermesSkin } from '@hermes/shared/skin'
import type { QueryClient } from '@tanstack/react-query'
import { type MutableRefObject, useCallback, useEffect, useRef } from 'react'

import { readActivePreview } from '@/app/chat/right-rail/preview-reader'
import { writeAgentTerminalChunk } from '@/app/right-sidebar/terminal/agent-terminal-stream'
import { readActiveTerminal } from '@/app/right-sidebar/terminal/buffer'
import { closeAgentTerminalByProc } from '@/app/right-sidebar/terminal/terminals'
import { burstVibeHearts } from '@/components/chat/vibe-hearts'
import { translateNow } from '@/i18n'
import { chatMessageText, type GatewayEventPayload, stampLiveUserRowId, textPart } from '@/lib/chat-messages'
import { coerceGatewayText, coerceThinkingText, normalizePersonalityValue } from '@/lib/chat-runtime'
import { playCompletionSound } from '@/lib/completion-sound'
import { resolveGatewayEventSessionId } from '@/lib/gateway-events'
import { triggerHaptic } from '@/lib/haptics'
import { modelOptionsQueryKey } from '@/lib/model-options'
import { isProviderSetupErrorMessage } from '@/lib/provider-setup-errors'
import { invalidateSlashCompletions } from '@/lib/slash-completion-cache'
import { type AgentNoticePayload, clearAgentNotice, nativeNoticeInput, showAgentNotice } from '@/store/agent-notices'
import { approvalModeForProfile, reconcileApprovalModeForProfile } from '@/store/approval-mode'
import { billingCtaLabel, clearBillingBlock, runBillingRecovery, setBillingBlock } from '@/store/billing-block'
import { clearClarifyRequest, normalizeChoices, setClarifyRequest, warnDroppedChoices } from '@/store/clarify'
import { setSessionCompacting } from '@/store/compaction'
import { refreshBackgroundProcesses } from '@/store/composer-status'
import { $gateway, getGatewayForProfile } from '@/store/gateway'
import { applyGoalStatusText } from '@/store/goals'
import {
  notifyCronChanged,
  notifyPairingChanged,
  notifyPetChanged,
  notifyPlatformsChanged,
  notifySessionsChanged,
  type PetChangeMeta,
  setChangeEventsAvailable
} from '@/store/live-sync'
import { dispatchNativeNotification } from '@/store/native-notifications'
import { isDiskFullErrorMessage, notify, notifyError } from '@/store/notifications'
import { requestDesktopOnboarding, requestDesktopOnboardingForCredentialWarning } from '@/store/onboarding'
import { revealDesktopPane } from '@/store/pane-focus'
import { flashPetActivity, markPetUnread, setPetActivity } from '@/store/pet'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import { followActiveSessionCwd } from '@/store/projects'
import {
  clearAllPrompts,
  clearApprovalRequest,
  clearSecretRequest,
  clearSudoRequest,
  hasPendingPromptForSession,
  setApprovalRequest,
  setSecretRequest,
  setSudoRequest
} from '@/store/prompts'
import { recordAgentReaction } from '@/store/reactions-local'
import {
  $currentCwd,
  $currentModel,
  $currentProvider,
  sessionMatchesStoredId,
  setCurrentBranch,
  setCurrentCwd,
  setCurrentFastMode,
  setCurrentPersonality,
  setCurrentReasoningEffort,
  setCurrentServiceTier,
  setCurrentUsage,
  setSessions,
  setTurnStartedAt,
  setYoloActive,
  usageFromSnapshot
} from '@/store/session'
import { clearTileRuntimeBinding, dropSessionState } from '@/store/session-states'
import { pruneDelegateFallbackSubagents, pruneFinishedSessionSubagents, upsertSubagent } from '@/store/subagents'
import { clearActiveSessionTodos } from '@/store/todos'
import { recordToolDiff } from '@/store/tool-diffs'
import { setSessionDraftingTool } from '@/store/tool-drafting'
import { reportInstallMethodWarning } from '@/store/updates'
import { setSessionWaitStatus } from '@/store/wait-status'
import { notifyWorkspaceChanged, toolChangedPath, toolMayMutateFiles } from '@/store/workspace-events'
// Leaf import (not the `@/themes` barrel) to avoid pulling the ThemeProvider
// module graph into the gateway event hot path.
import { ingestBackendSkin } from '@/themes/backend-sync'
import type { RpcEvent } from '@/types/hermes'

import type { ClientSessionState } from '../../../types'
import { finalizeInterruptedMessages } from '../use-prompt-actions/rewind'

import { hasSessionInfoStatePatch, sessionInfoStatePatch, SUBAGENT_EVENT_TYPES, toTodoPayload } from './utils'

function firstBillingLine(text: string): string {
  return (text || '').split('\n')[0]?.trim() ?? ''
}

function sameUsage(a: ClientSessionState['usage'], b: ClientSessionState['usage']): boolean {
  if (a === b) {
    return true
  }

  if (!a || !b) {
    return false
  }

  const aKeys = Object.keys(a) as (keyof NonNullable<ClientSessionState['usage']>)[]
  const bKeys = Object.keys(b) as (keyof NonNullable<ClientSessionState['usage']>)[]

  return aKeys.length === bKeys.length && aKeys.every(key => a[key] === b[key])
}

// Window during which a pre-submit `session.info { running: false }` heartbeat
// (sent before the server received `prompt.submit`) is ignored while waiting
// for server confirmation (`message.start` / `session.info { running: true }`).
const PRE_SUBMIT_IDLE_GRACE_MS = 5_000

/**
 * A turn failed on a billing wall (out of credits / payment required). The
 * gateway forwards the structured descriptor built by `agent/billing_links.py`;
 * we cache it per-session (drives the in-chat banner) AND raise one sticky,
 * billing-specific toast — never the generic "Hermes error" — with a smart CTA
 * (Nous → in-app Settings → Billing, other providers → their billing page).
 */
function surfaceBillingBlock(sessionId: string, raw: unknown): void {
  if (!raw || typeof raw !== 'object') {
    return
  }

  const block = raw as BillingBlock

  if (typeof block.provider !== 'string') {
    return
  }

  setBillingBlock(sessionId, block)

  const ctaCopy = {
    addCredits: translateNow('billingBlock.addCredits'),
    openBilling: translateNow('billingBlock.openBilling')
  }

  notify({
    // Collapse repeat walls from the same provider into one toast.
    id: `billing-block:${block.provider}`,
    kind: 'warning',
    icon: 'credit-card',
    title: block.is_nous
      ? translateNow('billingBlock.titleNous')
      : translateNow('billingBlock.titleProvider', block.provider_label),
    message: firstBillingLine(block.message) || translateNow('billingBlock.fallbackMessage'),
    // Sticky: a credit wall blocks every turn until resolved.
    durationMs: 0,
    action: { label: billingCtaLabel(block, ctaCopy), onClick: () => runBillingRecovery(block) }
  })
}

/**
 * Events that retire a "drafting a tool call" claim.
 *
 * `tool.generating` opens the claim and nothing closes it — a draft can be
 * abandoned without ever reaching `tool.start`, so enumerating the ways one
 * *ends* left the label on screen for the rest of the turn. Inverted: the
 * claim only covers what the model is emitting right now, and any other output
 * from the session proves it moved on. Same rule the TUI applies to its
 * transient trail lines (`turnController.pruneTransient`).
 */
const DRAFT_SUPERSEDING_EVENT_TYPES = new Set([
  'error',
  'message.complete',
  'message.delta',
  'message.start',
  'reasoning.delta',
  'thinking.delta',
  'tool.complete',
  'tool.progress',
  'tool.start'
])

const COMPACTION_RESUME_EVENT_TYPES = new Set([
  'message.delta',
  'message.interim',
  'thinking.delta',
  'reasoning.delta',
  'reasoning.available',
  'moa.reference',
  'moa.aggregating',
  'moa.progress',
  'moa.phase',
  'tool.start',
  'tool.progress',
  'tool.generating',
  'tool.complete'
])

let gatewayEventMessageSeq = 0

function nextGatewayEventMessageId(prefix: string): string {
  return `${prefix}-${Date.now()}-${++gatewayEventMessageSeq}`
}

interface GatewayEventDeps {
  activeGatewayProfile: string
  activeSessionIdRef: MutableRefObject<string | null>
  compactedTurnRef: MutableRefObject<Set<string>>
  compactionHydratePendingRef: MutableRefObject<Set<string>>
  evictSessionRuntime?: (runtimeId: string) => void
  hydrateFromStoredSession: (
    attempts?: number,
    storedSessionId?: string | null,
    runtimeSessionId?: string | null
  ) => Promise<void>
  lastCwdInfoSessionRef: MutableRefObject<string | null>
  nativeSubagentSessionsRef: MutableRefObject<Set<string>>
  appendAssistantDelta: (sessionId: string, delta: string, profile?: string) => void
  appendReasoningDelta: (sessionId: string, delta: string, replace?: boolean, profile?: string) => void
  completeAssistantMessage: (
    sessionId: string,
    text: string,
    responsePreviewed?: boolean,
    failure?: { error: string; errorRowId?: number; partial: boolean },
    reasoning?: string,
    profile?: string,
    userRowId?: number
  ) => void
  failAssistantMessage: (sessionId: string, errorMessage: string, profile?: string) => void
  flushQueuedDeltas: (sessionId?: string) => void
  finalizeInterimAssistantMessage: (sessionId: string, text: string, profile?: string) => void
  queryClient: QueryClient
  refreshHermesConfig: () => Promise<void>
  sessionInterrupted: (sessionId: string) => boolean
  sessionStateByRuntimeIdRef: MutableRefObject<Map<string, ClientSessionState>>
  updateSessionState: (
    sessionId: string,
    updater: (state: ClientSessionState) => ClientSessionState,
    storedSessionId?: string | null,
    profile?: string | null
  ) => ClientSessionState
  upsertToolCall: (
    sessionId: string,
    payload: GatewayEventPayload | undefined,
    phase: 'running' | 'complete',
    sourceEventType?: string,
    profile?: string
  ) => void
}

/** The gateway-event dispatcher, extracted from useMessageStream. */
export function useGatewayEventHandler(deps: GatewayEventDeps) {
  const {
    appendAssistantDelta,
    appendReasoningDelta,
    activeGatewayProfile,
    activeSessionIdRef,
    compactedTurnRef,
    compactionHydratePendingRef,
    evictSessionRuntime,
    hydrateFromStoredSession,
    lastCwdInfoSessionRef,
    nativeSubagentSessionsRef,
    completeAssistantMessage,
    failAssistantMessage,
    flushQueuedDeltas,
    finalizeInterimAssistantMessage,
    queryClient,
    refreshHermesConfig,
    sessionInterrupted,
    sessionStateByRuntimeIdRef,
    updateSessionState,
    upsertToolCall
  } = deps

  const unscopedStreamSessionIdRef = useRef<string | null>(null)
  const lastGlobalConfigSigRef = useRef<string | null>(null)

  // session.info arrives in bursts (agent build ready + turn end + title /
  // MCP / compress edges within the same second). Each used to fire its own
  // refreshHermesConfig — two REST calls (config + defaults) per event, per
  // turn, including for BACKGROUND sessions whose values the fetch can't even
  // apply. Coalesce to one trailing fetch per burst; the caller gates on
  // `apply` so background traffic doesn't schedule anything.
  const configRefreshTimerRef = useRef<null | number>(null)

  const scheduleConfigRefresh = useCallback(() => {
    if (configRefreshTimerRef.current !== null) {
      return
    }

    if (typeof window === 'undefined') {
      void refreshHermesConfig()

      return
    }

    configRefreshTimerRef.current = window.setTimeout(() => {
      configRefreshTimerRef.current = null
      void refreshHermesConfig()
    }, 300)
  }, [refreshHermesConfig])

  useEffect(
    () => () => {
      if (configRefreshTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(configRefreshTimerRef.current)
        configRefreshTimerRef.current = null
      }
    },
    []
  )

  return useCallback(
    (event: RpcEvent) => {
      const payload = event.payload as GatewayEventPayload | undefined
      const explicitSid = event.session_id || ''

      const route = resolveGatewayEventSessionId({
        activeSessionId: activeSessionIdRef.current,
        eventType: event.type,
        explicitSessionId: explicitSid,
        unscopedStreamSessionId: unscopedStreamSessionIdRef.current
      })

      unscopedStreamSessionIdRef.current = route.nextUnscopedStreamSessionId

      if (route.drop) {
        return
      }

      const sessionId = route.sessionId
      const isActiveEvent = !!sessionId && sessionId === activeSessionIdRef.current
      const eventProfile = event.profile?.trim() ? normalizeProfileKey(event.profile) : undefined

      // Mid-turn compaction does not emit another message.start. The first
      // model output or tool event proves summarization has finished and the
      // turn has resumed, so retire the phase label without waiting for the
      // whole turn to complete.
      if (sessionId && COMPACTION_RESUME_EVENT_TYPES.has(event.type) && compactedTurnRef.current.has(sessionId)) {
        setSessionCompacting(sessionId, false)
      }

      if (sessionId && DRAFT_SUPERSEDING_EVENT_TYPES.has(event.type)) {
        setSessionDraftingTool(sessionId, '')
      }

      if (event.type === 'gateway.ready') {
        // Seed the active skin into the desktop theme registry without applying,
        // so a fresh connect never overrides the user's persisted desktop theme.
        ingestBackendSkin((payload as { skin?: HermesSkin } | undefined)?.skin, { apply: false })
        // Backends with the change watcher broadcast pet/cron/sessions change
        // events; consumers demote their legacy polls to slow backstops.
        setChangeEventsAvailable(Boolean((payload as { change_events?: boolean } | undefined)?.change_events))

        return
      } else if (event.type === 'skin.changed') {
        // A runtime skin switch (Hermes activating an authored skin, or `/skin`
        // on another surface). Only the active profile's change repaints.
        const fromActiveProfile =
          !event.profile || normalizeProfileKey(event.profile) === normalizeProfileKey($activeGatewayProfile.get())

        if (fromActiveProfile) {
          ingestBackendSkin(payload as HermesSkin | undefined, { apply: true })
        }

        return
      } else if (
        event.type === 'pet.changed' ||
        event.type === 'cron.changed' ||
        event.type === 'sessions.changed' ||
        event.type === 'platforms.changed' ||
        event.type === 'pairing.changed'
      ) {
        // Change-watcher broadcasts (server._broadcast_watched_changes): the
        // backend's on-disk signature moved. Route to the live-sync ticks the
        // former pollers now subscribe to. Only the active profile's changes
        // apply — background profile sockets watch their own homes.
        const fromActiveChangeProfile =
          !event.profile || normalizeProfileKey(event.profile) === normalizeProfileKey($activeGatewayProfile.get())

        if (fromActiveChangeProfile) {
          if (event.type === 'pet.changed') {
            notifyPetChanged(payload as PetChangeMeta | undefined)
          } else if (event.type === 'cron.changed') {
            notifyCronChanged()
          } else if (event.type === 'platforms.changed') {
            notifyPlatformsChanged()
          } else if (event.type === 'pairing.changed') {
            notifyPairingChanged()
          } else {
            notifySessionsChanged()
          }
        }

        return
      } else if (event.type === 'session.reclaimed') {
        // The backend reclaimed a live session we may still be holding (idle
        // TTL, LRU cap, or the WS-orphan reap). Without this the runtime id
        // stays cached until something fails against it, which reads as the
        // session vanishing rather than being reclaimed. Drop the cached state
        // now — the stored row is untouched, so the sidebar keeps the
        // conversation and reopening it resumes from the DB.
        const reclaimedRuntimeId = String((payload as { session_id?: string } | undefined)?.session_id ?? '')

        if (reclaimedRuntimeId) {
          if (evictSessionRuntime) {
            evictSessionRuntime(reclaimedRuntimeId)
          } else {
            dropSessionState(reclaimedRuntimeId)
            clearTileRuntimeBinding(reclaimedRuntimeId)
          }
        }

        // The row's ended_at moved, so refresh the lists that render it.
        notifySessionsChanged()

        return
      } else if (event.type === 'session.info') {
        // Apply session-scoped fields when the event targets the active
        // session, OR when it's a global broadcast and we have no session.
        const apply = explicitSid ? isActiveEvent : !activeSessionIdRef.current
        const statePatch = sessionInfoStatePatch(payload)
        const hasStatePatch = hasSessionInfoStatePatch(statePatch)
        const modelChanged = typeof payload?.model === 'string'
        const providerChanged = typeof payload?.provider === 'string'
        const runningChanged = typeof payload?.running === 'boolean'
        // The backend stamps model/provider (as strings) on EVERY session.info,
        // so the presence flags above are true on every heartbeat/turn edge —
        // fine for the cheap atom writes below (nanostores skips identical
        // values), but they also drove queryClient.invalidateQueries, refetching
        // the model-options provider catalog once or twice per turn for a model
        // that never changed. Only a genuine VALUE change (vs the session's own
        // cached runtime state, captured before the state patch below applies;
        // composer atoms as the fallback for an uncached session) invalidates.
        const knownState = sessionId ? sessionStateByRuntimeIdRef.current.get(sessionId) : undefined
        const modelValueChanged = modelChanged && payload!.model !== (knownState?.model ?? $currentModel.get())

        const providerValueChanged =
          providerChanged && payload!.provider !== (knownState?.provider ?? $currentProvider.get())

        let approvalModeChanged = false

        // Config is profile-scoped, but session.info also arrives for background
        // sessions. Only an active-session event from the currently active
        // gateway may reconcile the foreground cache. Requiring the renderer's
        // source tag prevents an event queued before a profile swap from being
        // attributed to the newly active profile.
        if (
          isActiveEvent &&
          typeof payload?.approval_mode === 'string' &&
          event.profile &&
          normalizeProfileKey(event.profile) === normalizeProfileKey($activeGatewayProfile.get())
        ) {
          approvalModeChanged = approvalModeForProfile(event.profile) !== payload.approval_mode
          reconcileApprovalModeForProfile(event.profile, payload.approval_mode)
        }

        let configFieldsChanged = false

        if (apply) {
          if (sessionId) {
            configFieldsChanged =
              !knownState ||
              modelValueChanged ||
              providerValueChanged ||
              approvalModeChanged ||
              (statePatch.personality !== undefined && statePatch.personality !== knownState.personality) ||
              (statePatch.reasoningEffort !== undefined && statePatch.reasoningEffort !== knownState.reasoningEffort) ||
              (statePatch.serviceTier !== undefined && statePatch.serviceTier !== knownState.serviceTier) ||
              (statePatch.fast !== undefined && statePatch.fast !== knownState.fast) ||
              (statePatch.yolo !== undefined && statePatch.yolo !== knownState.yolo)
          } else {
            const globalSig = JSON.stringify([
              statePatch.model ?? null,
              statePatch.provider ?? null,
              statePatch.personality ?? null,
              statePatch.reasoningEffort ?? null,
              statePatch.serviceTier ?? null,
              statePatch.fast ?? null,
              statePatch.yolo ?? null,
              typeof payload?.approval_mode === 'string' ? payload.approval_mode : null
            ])

            if (globalSig !== lastGlobalConfigSigRef.current) {
              lastGlobalConfigSigRef.current = globalSig
              configFieldsChanged = true
            }
          }
        }

        if (apply) {
          // Do not call setCurrentModel / setCurrentProvider here. Composer
          // model/provider is sticky UI state (localStorage + manual picks).
          // Periodic session.info heartbeats often carry the profile default
          // (or a stale session model) and would silently revert the dropdown.
          // Active-session model/provider still flows through the session state
          // cache via updateSessionState → syncRuntimeMetadataToView below.

          if (typeof payload?.cwd === 'string') {
            // The active session's agent can relocate itself (new repo/worktree
            // via the terminal). When the SAME active session's cwd actually
            // moves, follow it — refresh the project tree + scope so the sidebar
            // tracks the live thread. A fresh selection (different session id)
            // is a switch, not a move, so it refreshes data without yanking scope.
            const cwdMoved = payload.cwd !== $currentCwd.get()
            const sameSession = !!sessionId && sessionId === lastCwdInfoSessionRef.current

            lastCwdInfoSessionRef.current = sessionId
            setCurrentCwd(payload.cwd)

            if (cwdMoved && sameSession) {
              void followActiveSessionCwd(payload.cwd)
            }
          }

          if (typeof payload?.branch === 'string') {
            setCurrentBranch(payload.branch)
          }

          if (typeof payload?.personality === 'string') {
            setCurrentPersonality(normalizePersonalityValue(payload.personality))
          }

          if (typeof payload?.reasoning_effort === 'string') {
            setCurrentReasoningEffort(payload.reasoning_effort)
          }

          if (typeof payload?.service_tier === 'string') {
            setCurrentServiceTier(payload.service_tier)
          }

          if (typeof payload?.fast === 'boolean') {
            setCurrentFastMode(payload.fast)
          }

          if (typeof payload?.yolo === 'boolean') {
            setYoloActive(payload.yolo)
          }
        }

        const incomingStoredId =
          typeof payload?.stored_session_id === 'string' && payload.stored_session_id.trim()
            ? payload.stored_session_id.trim()
            : undefined
        const previousStoredId = knownState?.storedSessionId ?? null
        const storedSessionRotated = Boolean(
          incomingStoredId && previousStoredId && incomingStoredId !== previousStoredId
        )

        if (sessionId && (hasStatePatch || (incomingStoredId && incomingStoredId !== previousStoredId))) {
          updateSessionState(
            sessionId,
            state => {
              const nextBranch = statePatch.branch ?? state.branch
              const nextCwd = statePatch.cwd ?? state.cwd
              const nextStoredId = incomingStoredId ?? state.storedSessionId
              let changed =
                nextBranch !== state.branch || nextCwd !== state.cwd || nextStoredId !== state.storedSessionId

              if (!changed) {
                for (const key of Object.keys(statePatch) as (keyof typeof statePatch)[]) {
                  if (key !== 'branch' && key !== 'cwd' && state[key] !== statePatch[key]) {
                    changed = true

                    break
                  }
                }
              }

              let nextMessages = state.messages

              if (storedSessionRotated && incomingStoredId) {
                let markedAncestor = false
                const updatedMessages = state.messages.map(message => {
                  if (message.sessionId && message.sessionId !== incomingStoredId && message.rewindable !== false) {
                    markedAncestor = true

                    return { ...message, rewindable: false }
                  }

                  return message
                })

                if (markedAncestor) {
                  nextMessages = updatedMessages
                  changed = true
                }
              }

              if (!changed) {
                return state
              }

              return {
                ...state,
                ...statePatch,
                branch: nextBranch,
                cwd: nextCwd,
                messages: nextMessages,
                storedSessionId: nextStoredId
              }
            },
            incomingStoredId,
            eventProfile
          )
        }

        if (sessionId && storedSessionRotated && incomingStoredId) {
          compactionHydratePendingRef.current.add(sessionId)

          const willBeBusy = runningChanged
            ? Boolean(payload?.running)
            : Boolean(knownState?.busy || knownState?.awaitingResponse || knownState?.streamId !== null)

          if (!willBeBusy) {
            compactionHydratePendingRef.current.delete(sessionId)
            void hydrateFromStoredSession(3, incomingStoredId, sessionId)
          }
        }

        // The running→busy transition must reach EVERY session, not just the
        // active one. The `apply` gate above correctly scopes view-only side
        // effects (setCurrentCwd, etc.) to the focused chat,
        // but the per-session busy state is what drives the sidebar working
        // indicator — a background session's turn start/finish must update
        // its dot without the user opening it. updateSessionState only
        // mutates the per-runtime cache entry, and syncSessionStateToView
        // guards the view publish to the active session, so this is safe.
        if (runningChanged && sessionId) {
          let settledRunningTurn = false
          let suppressedPreSubmitIdle = false

          updateSessionState(
            sessionId,
            state => {
              const busy = Boolean(payload!.running)

              if (busy) {
                // Don't re-arm busy from a stale session.info if the user
                // just clicked Stop (interrupted=true). The backend's
                // cooperative interrupt may not have propagated yet, so
                // running is still true in the heartbeat. The turn's
                // finally block will emit running=false to clear busy.
                if (state.interrupted) {
                  return state
                }

                if (state.busy && state.turnConfirmedByServer) {
                  return state
                }

                return {
                  ...state,
                  busy: true,
                  turnConfirmedByServer: true,
                  turnStartedAt: state.turnStartedAt ?? Date.now()
                }
              }

              // Suppress a pre-submit stale `running=false` heartbeat ONLY when
              // the server has not yet confirmed the turn started and the
              // optimistic submit is still fresh (<5s). Once the server has
              // confirmed running (or 5s elapsed without confirmation),
              // `running=false` is authoritative so a dropped `message.complete`
              // before the first payload can never leave `busy=true` stuck.
              const turnAgeMs = state.turnStartedAt !== null ? Date.now() - state.turnStartedAt : 0

              if (
                state.awaitingResponse &&
                !state.sawAssistantPayload &&
                !state.turnConfirmedByServer &&
                turnAgeMs < PRE_SUBMIT_IDLE_GRACE_MS
              ) {
                suppressedPreSubmitIdle = true

                return state
              }

              if (
                !state.busy &&
                !state.awaitingResponse &&
                !state.interrupted &&
                !state.turnConfirmedByServer &&
                !state.needsInput
              ) {
                return state
              }

              settledRunningTurn = true

              return {
                ...state,
                awaitingResponse: false,
                busy: false,
                // The cancelled turn has now settled on the backend; release
                // the interrupt latch so subsequent turns/events are not stuck.
                interrupted: false,
                needsInput: false,
                // The turn is over but its streaming bubble may still say
                // pending — running=false from the agent loop's finally block
                // is the ONLY settle signal when message.complete never
                // arrives (turn crash, reconnect gap). Left pending, that
                // bubble shows a thinking indicator forever, stranded
                // mid-transcript once the next user message lands after it.
                // finalizeInterruptedMessages un-pends kept text and drops
                // empty placeholders; on the normal path message.complete
                // already settled everything and this is a no-op.
                messages: finalizeInterruptedMessages(state.messages, state.streamId),
                pendingBranchGroup: null,
                streamId: null,
                turnConfirmedByServer: false,
                turnStartedAt: null
              }
            },
            payload?.stored_session_id || undefined,
            eventProfile
          )

          if (!payload?.running && !suppressedPreSubmitIdle) {
            if (settledRunningTurn || hasPendingPromptForSession(sessionId)) {
              clearAllPrompts(sessionId)
              clearClarifyRequest(undefined, sessionId)
              clearActiveSessionTodos(sessionId)
              setSessionCompacting(sessionId, false)
              setSessionDraftingTool(sessionId, '')
            }

            setSessionWaitStatus(sessionId, null)
          }
        }

        if (payload?.usage) {
          const nextUsage = usageFromSnapshot(payload.usage)

          if (sessionId) {
            updateSessionState(
              sessionId,
              state => (sameUsage(state.usage, nextUsage) ? state : { ...state, usage: nextUsage }),
              payload?.stored_session_id || undefined,
              eventProfile
            )
          }

          if (!explicitSid || isActiveEvent) {
            setCurrentUsage(nextUsage)
          }
        }

        requestDesktopOnboardingForCredentialWarning(payload?.credential_warning)

        if (apply) {
          reportInstallMethodWarning(payload?.install_warning)

          // Config refetch is only meaningful for the foreground context AND
          // when config/model fields actually moved — periodic 1Hz session.info
          // heartbeats restate the same fields and must not trigger REST calls.
          if (configFieldsChanged) {
            scheduleConfigRefresh()
          }
        }

        if (modelValueChanged || providerValueChanged) {
          void queryClient.invalidateQueries({
            queryKey:
              explicitSid && sessionId ? modelOptionsQueryKey(activeGatewayProfile, sessionId) : ['model-options']
          })
        }
      } else if (event.type === 'message.start') {
        if (!sessionId) {
          return
        }

        flushQueuedDeltas(sessionId)
        pruneFinishedSessionSubagents(sessionId)
        setSessionCompacting(sessionId, false)
        setSessionWaitStatus(sessionId, null)
        compactedTurnRef.current.delete(sessionId)
        nativeSubagentSessionsRef.current.delete(sessionId)
        // A fresh turn on this session optimistically clears its billing wall;
        // if credits are still exhausted the next failure re-raises it.
        clearBillingBlock(sessionId)

        if (isActiveEvent) {
          triggerHaptic('streamStart')
        }

        const autoStartUserText = typeof payload?.user === 'string' ? payload.user.trim() : ''

        const startUserRowId =
          typeof payload?.user_row_id === 'number' && Number.isFinite(payload.user_row_id)
            ? payload.user_row_id
            : undefined

        updateSessionState(
          sessionId,
          state => {
            // If the user clicked Stop (cancelRun set interrupted=true), don't
            // let a stale message.start from an in-flight LLM response re-arm
            // busy. Autonomous backend wakeups (background-process / async-subagent
            // completion turns) carry `payload.user` — those are brand-new turns
            // and must clear `interrupted` instead of being dropped.
            if (state.interrupted && !autoStartUserText) {
              return state
            }

            // Finalize any dangling pending assistant bubble from a prior turn
            // and reset `streamId: null` so the new turn NEVER appends deltas
            // into an earlier turn's assistant bubble above a new user prompt.
            let nextMessages = state.messages.some(m => m.role === 'assistant' && m.pending)
              ? state.messages.map(m => (m.role === 'assistant' && m.pending ? { ...m, pending: false } : m))
              : state.messages

            // Autonomous backend-triggered turns (background process completion,
            // goal continuation, kanban dispatch) carry `payload.user` so the
            // triggering prompt renders BEFORE the assistant reply instead of
            // appearing after it when `appendLiveSessionProjection` runs.
            if (autoStartUserText) {
              const normalizeLine = (value: string) => value.replace(/\s+/g, ' ').trim()
              const targetNorm = normalizeLine(autoStartUserText)
              let alreadyAtTail = false

              for (let i = nextMessages.length - 1; i >= 0; i -= 1) {
                const candidate = nextMessages[i]

                if (candidate.hidden || candidate.role === 'system') {
                  continue
                }

                if (candidate.role === 'assistant') {
                  break
                }

                if (candidate.role === 'user' && normalizeLine(chatMessageText(candidate)) === targetNorm) {
                  alreadyAtTail = true

                  break
                }
              }

              if (!alreadyAtTail) {
                nextMessages = [
                  ...nextMessages,
                  {
                    id: nextGatewayEventMessageId('user-auto'),
                    role: 'user',
                    parts: [textPart(autoStartUserText)],
                    timestamp: Math.floor(Date.now() / 1000)
                  }
                ]
              }
            }

            // Promote any trailing queued redirect bubble when its turn actually
            // starts so it becomes rewindable and eligible to receive this turn's
            // `user_row_id`.
            const trailingQueuedRedirectIndex = nextMessages.findLastIndex(
              m => m.role === 'user' && m.id.startsWith('user-redirect-queued-')
            )

            if (trailingQueuedRedirectIndex >= 0) {
              const hasAssistantAfterQueued = nextMessages
                .slice(trailingQueuedRedirectIndex + 1)
                .some(m => m.role === 'assistant' && !m.hidden)

              if (!hasAssistantAfterQueued) {
                nextMessages = nextMessages.map((m, i) =>
                  i === trailingQueuedRedirectIndex
                    ? { ...m, id: m.id.replace(/^user-redirect-queued-/, 'user-'), rewindable: undefined }
                    : m
                )
              }
            }

            nextMessages = stampLiveUserRowId(nextMessages, startUserRowId)

            return {
              ...state,
              messages: nextMessages,
              streamId: null,
              busy: true,
              awaitingResponse: true,
              sawAssistantPayload: false,
              interrupted: false,
              interimBoundaryPending: false,
              turnConfirmedByServer: true,
              turnStartedAt: Date.now()
            }
          },
          undefined,
          eventProfile
        )

        if (isActiveEvent) {
          setTurnStartedAt(Date.now())
        }
      } else if (event.type === 'message.delta') {
        if (sessionId) {
          const deltaText = coerceGatewayText(payload?.text)

          if (deltaText) {
            setSessionWaitStatus(sessionId, null)
          }

          appendAssistantDelta(sessionId, deltaText, eventProfile)
        }
      } else if (event.type === 'message.interim') {
        // The agent emitted interim assistant commentary (text alongside tool
        // calls, or the attempted final answer before a verify-on-stop nudge).
        // Finalize it as its own sealed bubble so message.complete doesn't wipe
        // it — the text was already streamed via message.delta and is visible.
        if (sessionId) {
          flushQueuedDeltas(sessionId)
          const text = coerceGatewayText(payload?.text)

          if (text) {
            finalizeInterimAssistantMessage(sessionId, text, eventProfile)
          }
        }
      } else if (event.type === 'thinking.delta') {
        // thinking.delta carries the kawaii spinner status (face + verb from
        // KawaiiSpinner), not real reasoning. The bottom-of-thread loading
        // indicator already covers that UX, so we ignore these events to
        // avoid a duplicative "Thinking" disclosure showing spinner text.
      } else if (event.type === 'reaction') {
        // Core-detected affection (ily / <3 / good bot) on the user's message.
        // Play hearts only for the visible session so background turns stay quiet.
        if (isActiveEvent && (payload?.kind ?? 'vibe') === 'vibe') {
          burstVibeHearts()
        }
      } else if (event.type === 'reasoning.delta') {
        if (sessionId) {
          const reasoningText = coerceThinkingText(payload?.text)

          if (reasoningText) {
            setSessionWaitStatus(sessionId, null)
          }

          appendReasoningDelta(sessionId, reasoningText, false, eventProfile)
        }

        if (isActiveEvent) {
          setPetActivity({ reasoning: true })
        }
      } else if (event.type === 'reasoning.available') {
        if (sessionId) {
          const reasoningText = coerceThinkingText(payload?.text)

          if (reasoningText) {
            setSessionWaitStatus(sessionId, null)
          }

          appendReasoningDelta(sessionId, reasoningText, true, eventProfile)
        }

        if (isActiveEvent) {
          setPetActivity({ reasoning: true })
        }
      } else if (event.type === 'moa.reference') {
        // MoA reference-model output — surface as a labelled thinking chunk
        // (tagged with the source model) before the aggregator's response, so
        // the mixture-of-agents process is visible. Reuses the reasoning
        // disclosure rather than introducing a parallel surface.
        if (sessionId) {
          const label = coerceGatewayText(payload?.label) || translateNow('chatExtras.moaReferenceFallback')
          const idx = typeof payload?.index === 'number' ? payload.index : undefined
          const cnt = typeof payload?.count === 'number' ? payload.count : undefined

          const header =
            idx && cnt
              ? translateNow('chatExtras.moaReferenceIndexed', idx, cnt, label)
              : translateNow('chatExtras.moaReference', label)

          const body = coerceThinkingText(payload?.text)
          const text = `${header}\n${body}\n\n`

          if (idx === undefined || idx <= 1) {
            // First reference: clear any stale reasoning left over from
            // before this turn's references start, same as before.
            appendReasoningDelta(sessionId, text, true, eventProfile)
          } else {
            // Later references must accumulate, not replace — otherwise
            // each new reference wipes out the ones already shown (#64658).
            // Queue-then-flush (rather than the streamed/batched queue path)
            // applies it immediately, since each reference arrives as one
            // complete block rather than incremental tokens. reasoning.delta
            // cannot be mid-flight here: MoAChatCompletions.reference_callback
            // (agent/moa_loop.py) fires "moa.reference" once per reference's
            // already-complete text, with no concurrent token stream for the
            // reference-gathering phase, so there is no in-flight delta to
            // collide with in the shared queue bucket.
            appendReasoningDelta(sessionId, text, false, eventProfile)
            flushQueuedDeltas(sessionId)
          }
        }

        if (isActiveEvent) {
          setPetActivity({ reasoning: true })
        }
      } else if (event.type === 'moa.aggregating') {
        // Status transition only; the aggregator's reply arrives via the normal
        // message stream. No reasoning/transcript mutation here.
        if (isActiveEvent) {
          setPetActivity({ reasoning: true })
        }
      } else if (event.type === 'moa.progress') {
        // Live reference fan-out progress ("refs k/n") — surfaced in the same
        // reasoning disclosure the references land in. These lines arrive
        // BEFORE any moa.reference event (references are only emitted once the
        // whole fan-out completes), and the first moa.reference replaces the
        // block, so the progress trail is self-cleaning.
        if (sessionId && typeof payload?.refs_done === 'number' && typeof payload?.refs_total === 'number') {
          const label = coerceGatewayText(payload?.label)

          const line = label
            ? `${translateNow('chatExtras.moaRefsProgressWithLabel', payload.refs_done, payload.refs_total, label)}\n`
            : `${translateNow('chatExtras.moaRefsProgress', payload.refs_done, payload.refs_total)}\n`

          appendReasoningDelta(sessionId, line, payload.refs_done <= 1, eventProfile)
          flushQueuedDeltas(sessionId)
        }

        if (isActiveEvent) {
          setPetActivity({ reasoning: true })
        }
      } else if (event.type === 'moa.phase') {
        // Phase transition — currently only phase="aggregator" (fan-out done,
        // aggregator acting). Append a one-line marker; the first
        // moa.reference that follows replaces the whole block.
        if (sessionId && payload?.phase === 'aggregator') {
          appendReasoningDelta(sessionId, translateNow('chatExtras.moaAggregating'), false, eventProfile)
          flushQueuedDeltas(sessionId)
        }

        if (isActiveEvent) {
          setPetActivity({ reasoning: true })
        }
      } else if (event.type === 'message.complete') {
        if (!sessionId) {
          return
        }

        // Turn ended — drop any blocking prompt still open for THIS session
        // (e.g. interrupted, or the approval already resolved). Scoped to the
        // session so a background turn finishing can't wipe the active chat's
        // prompt, and vice versa.
        clearAllPrompts(sessionId)
        clearClarifyRequest(undefined, sessionId)
        // Turn ended without a final `todo` update — drop a still-unfinished
        // list so "Tasks N/M" doesn't stay pinned above the composer with the
        // last item stuck pending/in_progress. Finished lists keep their linger.
        clearActiveSessionTodos(sessionId)
        setSessionCompacting(sessionId, false)
        setSessionWaitStatus(sessionId, null)

        flushQueuedDeltas(sessionId)

        // Keyed by session so only one window beeps when several are open.
        playCompletionSound(sessionId)

        const finalText = coerceGatewayText(payload?.text) || coerceGatewayText(payload?.rendered)

        // Terminal error frames (status "error") carry the failure in
        // structured fields: `error` is the message, and `partial` marks
        // `text` as streamed output to keep rather than the error string.
        const errorRowId =
          typeof payload?.error_row_id === 'number' && Number.isFinite(payload.error_row_id)
            ? payload.error_row_id
            : undefined

        const failure =
          payload?.status === 'error'
            ? {
                error:
                  coerceGatewayText(payload.error).trim() ||
                  finalText ||
                  translateNow('chatExtras.hermesReportedError'),
                ...(errorRowId !== undefined ? { errorRowId } : {}),
                partial: Boolean(payload.partial)
              }
            : undefined

        const completeUserRowId =
          typeof payload?.user_row_id === 'number' && Number.isFinite(payload.user_row_id)
            ? payload.user_row_id
            : undefined

        completeAssistantMessage(
          sessionId,
          finalText,
          payload?.response_previewed,
          failure,
          coerceThinkingText(payload?.reasoning),
          eventProfile,
          completeUserRowId
        )

        // Structured billing wall forwarded by the gateway (out of credits /
        // payment required) — cache it + raise a billing-specific toast.
        if (payload?.billing) {
          surfaceBillingBlock(sessionId, payload.billing)
        }

        if (isActiveEvent) {
          setTurnStartedAt(null)

          // Pet beat: a finished turn always celebrates — go straight to the
          // jump, never linger on the run/reason pose. One atom update (clears
          // toolRunning/reasoning AND sets celebrate together) so no stray "run"
          // frame leaks to the sprite — including the popped-out overlay, which
          // mirrors each activity change. The jump runs ~2 loops, then settles.
          flashPetActivity({ celebrate: true, reasoning: false, toolRunning: false }, 2200)

          // Light up the pet's mail icon if the user wasn't looking when the turn
          // finished — a glanceable "new message" hint on the popped-out overlay.
          // Cleared when they open the app via the mail icon or refocus the window.
          if (typeof document !== 'undefined' && !document.hasFocus()) {
            markPetUnread()
          }
        }

        if (payload?.usage) {
          const nextUsage = usageFromSnapshot(payload.usage)

          // Per-session twin FIRST (the statusbar reads it for focused tiles);
          // the primary-only global mirrors the ACTIVE session — ungated it
          // let a background tile's turn overwrite the primary's count.
          updateSessionState(
            sessionId,
            state => ({
              ...state,
              usage: nextUsage
            }),
            undefined,
            eventProfile
          )

          if (isActiveEvent) {
            setCurrentUsage(nextUsage)
          }
        }
      } else if (event.type === 'session.title') {
        // Live auto-title push (titler runs async, after the turn's refresh).
        const storedId = typeof payload?.session_id === 'string' ? payload.session_id : ''
        const nextTitle = typeof payload?.title === 'string' ? payload.title.trim() : ''

        if (storedId && nextTitle) {
          setSessions(prev => prev.map(s => (sessionMatchesStoredId(s, storedId) ? { ...s, title: nextTitle } : s)))
        }
      } else if (event.type === 'tool.generating') {
        // Announced while the model is still emitting the call's JSON, so it
        // carries a name and nothing else — no id, no args. Materializing a row
        // from it strands an argless placeholder whenever the bubble is sealed
        // before the real `tool.start` arrives, because the two can no longer be
        // reconciled across the boundary. It's a status, so say it as one.
        // A stopped turn can still emit a frame or two before the backend
        // notices, and naming a tool we will never run leaves the label up
        // until something else retires it. `mutateStream` drops late tool rows
        // on the same condition; the status line has to agree with it.
        if (!sessionId || sessionInterrupted(sessionId)) {
          return
        }

        setSessionDraftingTool(sessionId, typeof payload?.name === 'string' ? payload.name : '')

        if (isActiveEvent) {
          setPetActivity({ reasoning: false, toolRunning: true })
        }
      } else if (event.type === 'tool.start' || event.type === 'tool.progress') {
        if (!sessionId) {
          return
        }

        if (event.type === 'tool.start') {
          setSessionWaitStatus(sessionId, null)
        }

        flushQueuedDeltas(sessionId)
        upsertToolCall(sessionId, toTodoPayload(payload) ?? payload, 'running', event.type, eventProfile)

        if (isActiveEvent) {
          setPetActivity({ reasoning: false, toolRunning: true })
        }
      } else if (event.type === 'tool.complete') {
        if (sessionId) {
          flushQueuedDeltas(sessionId)
          upsertToolCall(sessionId, toTodoPayload(payload) ?? payload, 'complete', event.type, eventProfile)

          if (isActiveEvent) {
            setPetActivity({ toolRunning: false })
          }

          if (payload?.name === 'clarify') {
            clearClarifyRequest(payload?.tool_id || undefined, sessionId)
          }

          // Recompute "needs input" from the authoritative prompt stores so a
          // sibling parallel tool completing cannot clear the badge while
          // another clarify/approval/sudo/secret prompt is still waiting.
          const stillNeedsInput = hasPendingPromptForSession(sessionId)

          updateSessionState(
            sessionId,
            state => (state.needsInput === stillNeedsInput ? state : { ...state, needsInput: stillNeedsInput }),
            undefined,
            eventProfile
          )

          // terminal/process tool calls are the only things that spawn or reap
          // background processes — sync the composer status stack right after.
          if (!sessionInterrupted(sessionId) && (payload?.name === 'terminal' || payload?.name === 'process')) {
            void refreshBackgroundProcesses(sessionId)
          }
        }

        // The agent just created/deleted/renamed a skill, which adds or removes
        // its `/name` command. Drop the composer's cached `/` list so the new
        // skill is offerable now rather than after the hour-long TTL.
        if (payload?.name === 'skill_manage') {
          invalidateSlashCompletions()
        }

        if (typeof payload?.inline_diff === 'string' && payload.inline_diff.trim()) {
          recordToolDiff(payload.tool_id || payload.name || '', payload.inline_diff)
        }

        // A file-mutating tool just finished — nudge the git-mirroring surfaces
        // (coding rail, review pane, file tree) to refresh. Event-driven, not
        // polled: fires exactly when the agent touches the tree.
        if (payload && toolMayMutateFiles(payload)) {
          notifyWorkspaceChanged(toolChangedPath(payload))
        }
      } else if (SUBAGENT_EVENT_TYPES.has(event.type)) {
        // Detached/background subagents intentionally outlive a cancelled
        // parent turn, so keep ingesting their progress/completion events even
        // while `state.interrupted` is set for the parent turn.
        if (sessionId && payload) {
          if (!nativeSubagentSessionsRef.current.has(sessionId)) {
            pruneDelegateFallbackSubagents(sessionId)
          }

          nativeSubagentSessionsRef.current.add(sessionId)
          upsertSubagent(
            sessionId,
            payload as Record<string, unknown>,
            event.type === 'subagent.spawn_requested' || event.type === 'subagent.start',
            event.type
          )
        }
      } else if (event.type === 'clarify.request') {
        // Surface the clarify tool's overlay. The Python side is blocked on
        // `clarify.respond`, so without this handler the agent would hang
        // forever (see tools/clarify_tool.py + tui_gateway/server.py:_block).
        //
        // Store the request for whichever session raised it — even a background
        // one. clarify.request is a one-shot event; if we dropped it for an
        // unfocused session, that session would block on `clarify.respond`
        // indefinitely and re-focusing it could never recover (the event is
        // gone). Parking it per-session lets the user answer once they switch
        // over; the inline ClarifyTool reads the active session's entry.
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''
        const question = typeof payload?.question === 'string' ? payload.question : ''
        const rawChoices = payload?.choices
        const choices = normalizeChoices(rawChoices)

        if (requestId && question) {
          if (rawChoices != null && choices.length === 0) {
            warnDroppedChoices('gateway', question, rawChoices)
          }

          setClarifyRequest({
            requestId,
            question,
            choices: choices.length > 0 ? choices : null,
            sessionId: sessionId ?? null
          })

          if (sessionId) {
            // `clarify.request` is the blocking event the Python side waits on,
            // while the inline UI normally mounts from the earlier `tool.start`
            // row. If that row was missed (stream reconnect / hydration race) the
            // sidebar still says "needs input" but there is nowhere to render the
            // choices. Upsert a stable pending clarify tool row from the request
            // itself so the prompt stays answerable; a real tool.start/complete
            // with the same request id merges rather than duplicates.
            upsertToolCall(
              sessionId,
              { args: { choices, question }, name: 'clarify', tool_id: requestId },
              'running',
              undefined,
              eventProfile
            )

            // The transcript only renders the active session, so a background
            // clarify is otherwise invisible (the row just keeps spinning like
            // it's working). Flag the session so the sidebar shows a persistent
            // "needs input" indicator on its row — works for the active session
            // too, and survives alt-tab / window blur (unlike a toast).
            updateSessionState(sessionId, state => ({ ...state, needsInput: true }), undefined, eventProfile)
          }

          dispatchNativeNotification({
            body: question,
            kind: 'input',
            sessionId,
            title: translateNow('notifications.native.inputTitle')
          })
        }
      } else if (event.type === 'approval.request') {
        // Dangerous-command / execute_code approval. The Python side is blocked
        // in _await_gateway_decision() until approval.respond lands; without
        // this the agent stalls until its 5-min timeout and the tool is BLOCKED.
        // Park it per-session (like clarify) so a *background* profile's turn can
        // raise it and wait — the sidebar flags "needs input" and the inline bar
        // surfaces once the user focuses that chat.
        const command = typeof payload?.command === 'string' ? payload.command : ''

        const description =
          typeof payload?.description === 'string'
            ? payload.description
            : translateNow('chatExtras.dangerousCommandFallback')

        setApprovalRequest({
          // false only when a tirith warning forbids it; backend omits the field otherwise.
          allowPermanent: payload?.allow_permanent !== false,
          choices: Array.isArray(payload?.choices)
            ? payload.choices.filter(choice => typeof choice === 'string')
            : undefined,
          command,
          description,
          sessionId: sessionId ?? null,
          smartDenied: payload?.smart_denied === true
        })

        if (sessionId) {
          updateSessionState(sessionId, state => ({ ...state, needsInput: true }), undefined, eventProfile)
        }

        dispatchNativeNotification({
          actions: [
            { id: 'approve', text: translateNow('notifications.native.approveAction') },
            { id: 'reject', text: translateNow('notifications.native.rejectAction') }
          ],
          body: command || description,
          kind: 'approval',
          sessionId,
          title: translateNow('notifications.native.approvalTitle')
        })
      } else if (event.type === 'sudo.request') {
        // Sudo password capture (tools/terminal_tool.py). Blocked on
        // sudo.respond {request_id, password}.
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        if (requestId) {
          setSudoRequest({ requestId, sessionId: sessionId ?? null })

          if (sessionId) {
            updateSessionState(sessionId, state => ({ ...state, needsInput: true }), undefined, eventProfile)
          }

          dispatchNativeNotification({
            body: translateNow('notifications.native.inputBody'),
            kind: 'input',
            sessionId,
            title: translateNow('notifications.native.inputTitle')
          })
        }
      } else if (event.type === 'secret.request') {
        // Skill credential capture (tools/skills_tool.py). Blocked on
        // secret.respond {request_id, value}.
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        if (requestId) {
          const envVar = typeof payload?.env_var === 'string' ? payload.env_var : ''
          const promptText = typeof payload?.prompt === 'string' ? payload.prompt : ''

          setSecretRequest({
            requestId,
            envVar,
            prompt: promptText,
            sessionId: sessionId ?? null
          })

          if (sessionId) {
            updateSessionState(sessionId, state => ({ ...state, needsInput: true }), undefined, eventProfile)
          }

          dispatchNativeNotification({
            body: promptText || envVar || translateNow('notifications.native.inputBody'),
            kind: 'input',
            sessionId,
            title: translateNow('notifications.native.inputTitle')
          })
        }
      } else if (event.type === 'clarify.expire') {
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        clearClarifyRequest(requestId || undefined, sessionId ?? undefined)

        if (sessionId) {
          const stillNeedsInput = hasPendingPromptForSession(sessionId)

          updateSessionState(
            sessionId,
            state => (state.needsInput === stillNeedsInput ? state : { ...state, needsInput: stillNeedsInput }),
            undefined,
            eventProfile
          )
        }
      } else if (event.type === 'sudo.expire') {
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        clearSudoRequest(sessionId ?? undefined, requestId || undefined)

        if (sessionId) {
          const stillNeedsInput = hasPendingPromptForSession(sessionId)

          updateSessionState(
            sessionId,
            state => (state.needsInput === stillNeedsInput ? state : { ...state, needsInput: stillNeedsInput }),
            undefined,
            eventProfile
          )
        }
      } else if (event.type === 'secret.expire') {
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        clearSecretRequest(sessionId ?? undefined, requestId || undefined)

        if (sessionId) {
          const stillNeedsInput = hasPendingPromptForSession(sessionId)

          updateSessionState(
            sessionId,
            state => (state.needsInput === stillNeedsInput ? state : { ...state, needsInput: stillNeedsInput }),
            undefined,
            eventProfile
          )
        }
      } else if (event.type === 'approval.expire') {
        clearApprovalRequest(sessionId ?? undefined)

        if (sessionId) {
          const stillNeedsInput = hasPendingPromptForSession(sessionId)

          updateSessionState(
            sessionId,
            state => (state.needsInput === stillNeedsInput ? state : { ...state, needsInput: stillNeedsInput }),
            undefined,
            eventProfile
          )
        }
      } else if (event.type === 'terminal.read.request') {
        // read_terminal tool: serialize the renderer's xterm buffer and answer
        // immediately (Python blocks on the respond). Empty text = no live pane.
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        if (requestId) {
          const start = typeof payload?.start === 'number' ? payload.start : undefined
          const count = typeof payload?.count === 'number' ? payload.count : undefined
          const result = readActiveTerminal({ start, count })
          const responseGateway = (eventProfile ? getGatewayForProfile(eventProfile) : null) ?? $gateway.get()

          void responseGateway
            ?.request('terminal.read.respond', {
              request_id: requestId,
              text: result ? JSON.stringify(result) : ''
            })
            .catch(() => undefined)
        }
      } else if (event.type === 'preview.read.request') {
        // read_preview tool: serialize the active preview tab (a Browser
        // webview's page text is async) and answer. Empty text = nothing open.
        const requestId = typeof payload?.request_id === 'string' ? payload.request_id : ''

        if (requestId) {
          const start = typeof payload?.start === 'number' ? payload.start : undefined
          const count = typeof payload?.count === 'number' ? payload.count : undefined
          const responseGateway = (eventProfile ? getGatewayForProfile(eventProfile) : null) ?? $gateway.get()

          void readActivePreview({ count, start })
            .then(result =>
              responseGateway?.request('preview.read.respond', {
                request_id: requestId,
                text: result ? JSON.stringify(result) : ''
              })
            )
            .catch(() => undefined)
        }
      } else if (event.type === 'agent.terminal.output') {
        // Live chunk from a background process → its read-only agent terminal tab.
        writeAgentTerminalChunk(payload?.process_id ?? '', payload?.chunk ?? '')
      } else if (event.type === 'terminal.close') {
        // Agent closed its own read-only tab via the desktop-gated close_terminal tool.
        // The process is untouched — this only drops the view.
        closeAgentTerminalByProc(payload?.process_id ?? '')
      } else if (event.type === 'pane.reveal') {
        // Agent revealed a pane via the desktop-gated focus_pane tool, in
        // response to an explicit user request. Active session only — a
        // background turn must never move the user's focus (desktop AGENTS.md:
        // offer, don't hijack).
        if (isActiveEvent) {
          revealDesktopPane(payload?.pane ?? '')
        }
      } else if (event.type === 'message.reaction') {
        // The agent reacted to a message via the desktop-gated
        // react_to_message tool. Already persisted — this only paints it now
        // instead of at the next resume. Fresh ChatMessage object per change:
        // the runtime repository caches normalized ThreadMessages in a WeakMap
        // keyed by ChatMessage identity.
        const reactedRowId = payload?.row_id

        if (typeof reactedRowId === 'number' && sessionId) {
          const nextReactions = Array.isArray(payload?.reactions) ? payload.reactions : []
          const reactedRole = payload?.role === 'assistant' ? 'assistant' : 'user'

          updateSessionState(
            sessionId,
            state => {
              const messages = state.messages
              // Preferred leg: the message already knows its durable row id
              // (rehydrated transcript, or a live row that has round-tripped).
              const byRowId = messages.find(message => message.rowId === reactedRowId)

              if (byRowId) {
                // Overlay survives the end-of-turn resume, which rebuilds from
                // in-memory history that doesn't carry this mid-turn DB write.
                recordAgentReaction(reactedRowId, nextReactions)

                return {
                  ...state,
                  messages: messages.map(message =>
                    message.rowId === reactedRowId ? { ...message, reactions: nextReactions } : message
                  )
                }
              }

              // Live leg: the targeted message is still optimistic (no rowId —
              // it hasn't round-tripped through a resume). The agent's default
              // target is the newest message of that role, so stamp the reaction
              // AND the now-known row id onto it. Without this the event matches
              // nothing and the reaction only appears after a reload.
              const lastIndex = messages.findLastIndex(
                message => message.role === reactedRole && message.rowId === undefined
              )

              if (lastIndex === -1) {
                return state
              }

              recordAgentReaction(reactedRowId, nextReactions)

              return {
                ...state,
                messages: messages.map((message, index) =>
                  index === lastIndex ? { ...message, rowId: reactedRowId, reactions: nextReactions } : message
                )
              }
            },
            undefined,
            eventProfile
          )
        }
      } else if (event.type === 'status.update') {
        if (sessionId && payload?.kind === 'compacting') {
          setSessionCompacting(sessionId, true)
          compactedTurnRef.current.add(sessionId)
          compactionHydratePendingRef.current.add(sessionId)
        } else if (sessionId && payload?.kind === 'compacted') {
          setSessionCompacting(sessionId, false)
          compactedTurnRef.current.delete(sessionId)
          // Keep compactionHydratePendingRef armed until the turn settles so
          // post-compaction lineage, compacted flags, and fresh rowIds hydrate.
          compactionHydratePendingRef.current.add(sessionId)
        } else if (sessionId && payload?.kind === 'process') {
          // The gateway's notification poller announces background process
          // completions / watch matches here — re-sync the status stack.
          void refreshBackgroundProcesses(sessionId)
        } else if (sessionId && payload?.kind === 'goal') {
          applyGoalStatusText(sessionId, coerceGatewayText(payload?.text))
        } else if (sessionId && payload?.kind === 'wait') {
          setSessionWaitStatus(sessionId, coerceGatewayText(payload?.text))
        } else if (sessionId && payload?.kind === 'lifecycle') {
          const text = coerceGatewayText(payload?.text).trim()

          if (text && /rate limit|overload|retry|failover|backoff|429|503|529|↻|⚡|⏳|⚠️/i.test(text)) {
            setSessionWaitStatus(sessionId, text)
          }
        } else if (payload?.kind === 'warn') {
          const text = coerceGatewayText(payload?.text).trim()

          if (text) {
            notify({
              durationMs: 8_000,
              id: `gateway-warn:${text}`,
              kind: 'warning',
              message: text,
              title: 'Hermes'
            })
          }
        }
      } else if (event.type === 'review.summary') {
        // Self-improvement background review saved something to memory/skills
        // and emitted a persistent summary (Python formats it as
        // "💾 Self-improvement review: …"). The CLI prints this via
        // prompt_toolkit and the Ink TUI renders it as a system line; the
        // desktop has neither, so without this handler the skill/memory
        // change happens silently. Surface it as a persistent system message
        // in the transcript so the user is always informed — it must not be a
        // transient toast that can be missed.
        const text = coerceGatewayText(payload?.text).trim()

        if (text && sessionId) {
          flushQueuedDeltas(sessionId)
          updateSessionState(
            sessionId,
            state => ({
              ...state,
              messages: [
                ...state.messages,
                {
                  id: nextGatewayEventMessageId('review-summary'),
                  role: 'system',
                  parts: [textPart(text)],
                  timestamp: Math.floor(Date.now() / 1000)
                }
              ]
            }),
            undefined,
            eventProfile
          )
        }
      } else if (event.type === 'notification.show') {
        // Driver-agnostic agent notice (credits usage/grant/depleted/restored
        // from `agent/credits_tracker.py`). The Ink TUI renders these in its
        // status bar; the desktop renders them as toasts. The notice key doubles
        // as the toast id, so the escalating 50→75→90 credits line replaces in
        // place instead of stacking. Account-wide signal — shown regardless of
        // which session is focused.
        const notice = event.payload as AgentNoticePayload | undefined

        showAgentNotice(notice)

        // The urgent pair (access paused / restored) also breaks through as a
        // native OS notification when Hermes is backgrounded; dispatch is gated
        // by the user's notification prefs + backgrounded check.
        const native = nativeNoticeInput(notice, translateNow('notifications.native.creditsTitle'))

        if (native) {
          dispatchNativeNotification(native)
        }

        // A credits crossing moves the account balance. Settings → Billing polls
        // `billing.state` every 30s; nudge it so the page reflects the crossing
        // immediately instead of up to 30s late.
        if (notice?.key?.startsWith('credits.')) {
          void queryClient.invalidateQueries({ queryKey: ['billing', 'state'] })
        }
      } else if (event.type === 'notification.clear') {
        // Key-matched dismissal (e.g. credits restored clears the depleted
        // notice). notify() keys the toast by the notice key, so this maps
        // straight to dismissNotification(key).
        clearAgentNotice((event.payload as AgentNoticePayload | undefined)?.key)
      } else if (event.type === 'error') {
        const errorMessage = payload?.message || translateNow('chatExtras.hermesReportedError')
        const looksLikeProviderSetup = isProviderSetupErrorMessage(errorMessage)

        // A turn that errors out has also ended — drop any open blocking prompt
        // for this session so an approval/sudo/secret overlay can't linger past
        // the failed turn (same intent as the message.complete clear).
        if (sessionId) {
          clearAllPrompts(sessionId)
          clearClarifyRequest(undefined, sessionId)
          clearActiveSessionTodos(sessionId)
          setSessionCompacting(sessionId, false)
          setSessionWaitStatus(sessionId, null)
          compactedTurnRef.current.delete(sessionId)
        }

        if (isActiveEvent) {
          setPetActivity({ reasoning: false, toolRunning: false })
          flashPetActivity({ error: true })
        }

        dispatchNativeNotification({
          body: errorMessage,
          kind: 'turnError',
          sessionId,
          title: translateNow('notifications.native.turnErrorTitle')
        })

        if (looksLikeProviderSetup) {
          requestDesktopOnboarding(errorMessage)
        } else if (isDiskFullErrorMessage(errorMessage)) {
          notifyError(new Error(errorMessage), translateNow('notifications.errors.diskFull'))
        } else {
          // Toast globally, not just when the failing thread is focused: a
          // turn-ending error (e.g. out of funds) blocks every thread, so the
          // inline error alone is too easy to miss. The stable id collapses the
          // same error from multiple blocked threads into one toast.
          notify({
            id: `gateway-error:${errorMessage}`,
            kind: 'error',
            title: translateNow('chatExtras.hermesErrorTitle'),
            message: errorMessage
          })
        }

        if (sessionId) {
          flushQueuedDeltas(sessionId)
          failAssistantMessage(sessionId, errorMessage, eventProfile)
        }

        if (isActiveEvent) {
          setTurnStartedAt(null)
        }
      }
    },
    [
      appendAssistantDelta,
      appendReasoningDelta,
      activeSessionIdRef,
      activeGatewayProfile,
      compactedTurnRef,
      compactionHydratePendingRef,
      completeAssistantMessage,
      evictSessionRuntime,
      failAssistantMessage,
      finalizeInterimAssistantMessage,
      flushQueuedDeltas,
      hydrateFromStoredSession,
      lastCwdInfoSessionRef,
      nativeSubagentSessionsRef,
      queryClient,
      scheduleConfigRefresh,
      sessionInterrupted,
      sessionStateByRuntimeIdRef,
      updateSessionState,
      upsertToolCall
    ]
  )
}
