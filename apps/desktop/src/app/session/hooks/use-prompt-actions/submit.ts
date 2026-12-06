import { type MutableRefObject, useCallback } from 'react'

import { PROMPT_SUBMIT_REQUEST_TIMEOUT_MS } from '@/hermes'
import { translateNow, type Translations } from '@/i18n'
import { type ChatMessage, textPart } from '@/lib/chat-messages'
import { attachmentDisplayText, optimisticAttachmentRef } from '@/lib/chat-runtime'
import { sanitizeComposerInput } from '@/lib/composer-input-sanitize'
import { isBusySessionModelSwitch } from '@/lib/gateway-rpc'
import { setMutableRef } from '@/lib/mutable-ref'
import {
  isVoicePlaybackActive,
  markVoicePlaybackInterrupted,
  stopVoicePlayback,
  takeVoicePlaybackInterrupted
} from '@/lib/voice-playback'
import {
  $composerAttachments,
  clearComposerAttachments,
  type ComposerAttachment,
  terminalContextBlocksFromDraft
} from '@/store/composer'
import { clearNotifications, notify, notifyError } from '@/store/notifications'
import { requestDesktopOnboarding } from '@/store/onboarding'
import {
  clearPendingSessionModelIfMatches,
  getPendingSessionModel,
  type PendingSessionModelOverride,
  resumeModelOverrideParams,
  syncResumedSessionModel
} from '@/store/pending-session-model'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import {
  $messages,
  $sessions,
  resolveComposerSessionKey,
  setActiveSessionId,
  setAwaitingResponse,
  setBusy,
  setCurrentModel,
  setCurrentProvider,
  setMessages,
  touchSessionActivity
} from '@/store/session'
import { $sessionStates, dropSessionState } from '@/store/session-states'
import type { SessionRuntimeInfo } from '@/types/hermes'

import type { ClientSessionState } from '../../../types'
import { sessionContextDrift } from '../session-context-drift'
import { resolveSessionProfile } from '../use-session-actions/utils'

import { finalizeInterruptedMessages } from './rewind'
import {
  _submitInFlight,
  canonicalSubmitLockKey,
  type GatewayRequest,
  inlineErrorMessage,
  isGatewayTimeoutError,
  isProviderSetupError,
  isSessionBusyError,
  isSessionNotFoundError,
  isTargetSessionBusy,
  type SubmitTextOptions,
  withSessionBusyRetry
} from './utils'

interface SubmitPromptDeps {
  activeSessionIdRef: MutableRefObject<string | null>
  busyRef: MutableRefObject<boolean>
  copy: Translations['desktop']
  createBackendSessionForSend: (preview?: string | null) => Promise<string | null>
  discardQueuedDeltas?: (sessionId: string) => void
  evictSessionRuntime?: (runtimeId: string, options?: { preserveStoredResources?: boolean }) => void
  getRoutedStoredSessionId: () => null | string
  getRuntimeIdForStoredSession: (storedSessionId: string) => null | string
  getRouteToken: () => string
  onTurnStart?: (sessionId: string) => void
  requestGateway: GatewayRequest
  resumeStoredSession: (storedSessionId: string) => Promise<void> | void
  selectedStoredSessionIdRef: MutableRefObject<string | null>
  syncAttachmentsForSubmit: (
    sessionId: string,
    attachments: ComposerAttachment[],
    options?: { updateComposerAttachments?: boolean }
  ) => Promise<ComposerAttachment[]>
  updateSessionState: (
    sessionId: string,
    updater: (state: ClientSessionState) => ClientSessionState,
    storedSessionId?: string | null,
    profile?: string | null
  ) => ClientSessionState
  /** Composer-scope seams: the main chat runs on the module-level globals
   *  (defaults); a session tile injects its own so a tile submit never writes
   *  the primary view's $busy/$messages or clears the main attachment chips. */
  scope?: {
    clearAttachments: () => void
    onRuntimeRecovered?: (newRuntimeId: string, storedSessionId: string | null) => void
    readAttachments: () => ComposerAttachment[]
    setAwaitingResponse: (awaiting: boolean) => void
    setBusy: (busy: boolean) => void
    setMessages: (updater: (current: ChatMessage[]) => ChatMessage[]) => void
  }
}

// Stable identity — a fresh default object per render would churn the
// useCallback below on every render.
const MAIN_SUBMIT_SCOPE: NonNullable<SubmitPromptDeps['scope']> = {
  clearAttachments: clearComposerAttachments,
  onRuntimeRecovered: newId => setActiveSessionId(newId),
  readAttachments: () => $composerAttachments.get(),
  setAwaitingResponse,
  setBusy,
  setMessages
}

/** The prompt submit pipeline, extracted from usePromptActions. */
export function useSubmitPrompt(deps: SubmitPromptDeps) {
  const {
    activeSessionIdRef,
    busyRef,
    copy,
    createBackendSessionForSend,
    discardQueuedDeltas,
    evictSessionRuntime,
    getRoutedStoredSessionId,
    getRuntimeIdForStoredSession,
    getRouteToken,
    onTurnStart,
    requestGateway,
    resumeStoredSession,
    selectedStoredSessionIdRef,
    syncAttachmentsForSubmit,
    updateSessionState,
    scope = MAIN_SUBMIT_SCOPE
  } = deps

  return useCallback(
    async (rawText: string, options?: SubmitTextOptions) => {
      const visibleText = sanitizeComposerInput(rawText).trim()
      const usingComposerAttachments = !options?.attachments

      // Drop undefined/null holes a session switch or draft restore can leave in
      // the attachments array (same bug class as AttachmentList #49624). Without
      // this, the sibling iterations below (a.kind / a.label / a.refText, and the
      // sync step) throw "Cannot read properties of undefined (reading 'refText')"
      // and break the chat surface.
      const attachments = (options?.attachments ?? scope.readAttachments()).filter((a): a is ComposerAttachment =>
        Boolean(a)
      )

      const terminalContextBlocks = terminalContextBlocksFromDraft(rawText).join('\n\n')
      const hasImage = attachments.some(a => a.kind === 'image')

      // Refs are recomputed after sync (file.attach rewrites @file: refs to
      // workspace-relative paths the remote gateway can resolve). Seed the
      // optimistic message with the pre-sync refs, then rewrite once synced.
      // Images use their base64 preview so the thumbnail renders inline without
      // a (remote-mode 403-prone) /api/media fetch — see optimisticAttachmentRef.
      let attachmentRefs = attachments.map(optimisticAttachmentRef).filter((r): r is string => Boolean(r))
      let replayRefs = attachments.map(attachmentDisplayText).filter((r): r is string => Boolean(r))

      const buildContextText = (atts: ComposerAttachment[]): string => {
        // atts may be the post-sync array, which can reintroduce holes; filter
        // before touching a.refText / a.kind.
        const present = atts.filter((a): a is ComposerAttachment => Boolean(a))

        const contextRefs = present
          .map(a => a.refText)
          .filter(Boolean)
          .join('\n')

        return (
          [contextRefs, terminalContextBlocks, visibleText].filter(Boolean).join('\n\n') ||
          (present.some(a => a.kind === 'image') ? translateNow('chatExtras.defaultImagePrompt') : '')
        )
      }

      let submittedText = options?.displayText ? undefined : buildContextText(attachments) || undefined

      // Queue drains fire on the busy→false settle edge, where busyRef (synced
      // from $busy by a separate effect) may still read true — honoring it would
      // bounce the drained send. The drain lock serializes them; the user path
      // keeps the guard so a stray Enter mid-turn can't double-submit.
      //
      // The guard reads the TARGET session's busy state (isTargetSessionBusy),
      // not the foreground flag: an explicit target (tile, queue drain) is
      // frequently not the session on screen, so the foreground flag would gate
      // one session's send on another session's turn.
      const hasSendable = Boolean(visibleText || terminalContextBlocks || attachments.length || hasImage)

      const guardSessionId = options?.sessionId ?? activeSessionIdRef.current

      if (
        !hasSendable ||
        (!options?.fromQueue && isTargetSessionBusy($sessionStates.get(), guardSessionId, busyRef.current))
      ) {
        return false
      }

      // Typing barge-in: a new send silences any in-flight spoken reply.
      if (isVoicePlaybackActive()) {
        markVoicePlaybackInterrupted()
        stopVoicePlayback()
      }

      // Barged mid-speech (here or via the voice loop's VAD)? Flag the submit
      // so the backend notes the interruption to the model.
      const interrupted = takeVoicePlaybackInterrupted()

      // Queue drains carry their source session explicitly. A background drain
      // must never inherit the currently selected session after the user moves
      // to another chat.
      const targetStoredSessionId = options?.storedSessionId ?? selectedStoredSessionIdRef.current

      const targetStartedInCurrentView =
        !targetStoredSessionId || targetStoredSessionId === selectedStoredSessionIdRef.current

      // A queued/background drain whose runtime binding was reaped must NOT
      // inherit the foreground runtime id when its storedSessionId targets a
      // different session — that would land the queued prompt in whichever
      // session the user happens to be viewing (cross-session leak). When the
      // drain is for the current view (no storedSessionId, or it matches the
      // foreground), the foreground runtime is correct and must be kept.
      const isBackgroundQueueDrain = Boolean(
        options?.fromQueue && options?.storedSessionId && options.storedSessionId !== selectedStoredSessionIdRef.current
      )

      let sessionId: null | string = options?.sessionId ?? (isBackgroundQueueDrain ? null : activeSessionIdRef.current)

      // A QUEUED runtime id is authoritative ONLY while it still belongs to its
      // stored session. On a session switch the composer's queue key flips with
      // the route while the foreground runtime id lags a resume behind, so a
      // drain can fire with storedSessionId=B but sessionId=A-runtime — and the
      // prompt.submit below would land B's queued prompt (and its whole answer
      // turn) inside A. Verify the pair against the central binding and drop a
      // stale queued id: the targetStoredSessionId resume path below then
      // rebinds the right runtime, exactly as a background drain with an
      // unknown binding does.
      //
      // Scoped to fromQueue on purpose. Only a drain pairs identifiers from two
      // different clocks; every other explicit-target caller resolves both ids
      // in the same tick and is authoritative by construction. A slash skill
      // dispatch into a fresh ⌘T tab (slash.ts) passes exactly this shape —
      // sessionId=tab-runtime, storedSessionId=tab-stored, no central binding
      // recorded yet — so an unscoped check would null the target and silently
      // drop the kickoff.
      //
      // The identity pair (storedSessionId === sessionId) is the fresh-chat
      // fallback — an unpersisted conversation's queue key IS its runtime id,
      // so it has no central binding to check against and is left untouched.
      if (
        options?.fromQueue &&
        options.sessionId &&
        options.storedSessionId &&
        options.storedSessionId !== options.sessionId
      ) {
        const boundRuntimeId = getRuntimeIdForStoredSession(options.storedSessionId)

        if (boundRuntimeId !== options.sessionId) {
          sessionId = boundRuntimeId
        }
      }

      // Pin the foreground session context for the whole async submit pipeline.
      // Without this, a fast session switch during session.resume / file.attach
      // can redirect the user's text into a different chat (#54527). Mutable —
      // not const — because a new-chat submit legitimately re-homes to the
      // session it creates (see the re-pin after createBackendSessionForSend).
      const startingActiveSessionId = activeSessionIdRef.current
      const selectedStoredSessionId = selectedStoredSessionIdRef.current
      const routedStoredSessionId = getRoutedStoredSessionId()

      const routedRuntimeId = routedStoredSessionId ? getRuntimeIdForStoredSession(routedStoredSessionId) : null

      const routedSessionNeedsResume = Boolean(
        routedStoredSessionId &&
        (selectedStoredSessionId !== routedStoredSessionId ||
          !startingActiveSessionId ||
          startingActiveSessionId !== routedRuntimeId)
      )

      let startingStoredSessionId = routedSessionNeedsResume
        ? routedStoredSessionId
        : (selectedStoredSessionId ?? routedStoredSessionId)

      let startingRouteToken = getRouteToken()

      // Reason string (or null) for why the session context genuinely drifted
      // under this in-flight submit. sessionContextDrift ignores the churn a
      // busy gateway produces (selection null-resets on a gateway/profile
      // switch, search/hash-only route changes, background active-ref
      // retargets) so a second-session send doesn't silently abort — it fires
      // only on a real move to a DIFFERENT chat. Reads the live refs/route each
      // call and measures against the (mutable) baseline, which is re-pinned to
      // the created chat after createBackendSessionForSend. submitTargetStoredId
      // is the stored session this submit targets, so a move ONTO it (the
      // pipeline's own re-home) is never counted as drift.
      const sessionDriftReason = (): string | null =>
        targetStartedInCurrentView
          ? sessionContextDrift({
              startRouteToken: startingRouteToken,
              nowRouteToken: getRouteToken(),
              startSelectedStoredId: startingStoredSessionId,
              nowSelectedStoredId: selectedStoredSessionIdRef.current,
              submitTargetStoredId: startingStoredSessionId,
              composerScope: options?.composerScope,
              // The composer keys drafts/attachments on the durable lineage
              // root (survives auto-compression tip rotation), while
              // startingStoredSessionId is the live tip — resolve the target
              // into the same lineage-root domain before comparing, or every
              // submit into a session that has ever compressed would
              // false-positive-abort.
              submitTargetComposerScope: resolveComposerSessionKey(startingStoredSessionId, $sessions.get())
            })
          : null

      const targetIsCurrentView = (): boolean => targetStartedInCurrentView && !sessionDriftReason()

      // One submit in flight per session — drop any concurrent re-fire so a
      // stalled turn can't stack the same prompt into multiple real turns. The
      // foreground ChatBar and background drainers can briefly overlap during a
      // session switch; this per-session lock makes that safe.
      const submitLockKey = canonicalSubmitLockKey(targetStoredSessionId, sessionId, startingActiveSessionId)

      if (_submitInFlight.has(submitLockKey)) {
        return false
      }

      _submitInFlight.add(submitLockKey)
      let submitLockReleased = false

      const releaseSubmitLock = () => {
        if (!submitLockReleased) {
          submitLockReleased = true
          _submitInFlight.delete(submitLockKey)
        }
      }

      const optimisticId = `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

      // What the bubble shows. A `/skill` send carries the whole expanded
      // skill body as its text — model-facing scaffolding — so the dispatcher
      // hands us the invocation to render instead. Everything else shows what
      // was typed.
      const bubbleText = options?.displayText ?? visibleText

      const buildUserMessage = (): ChatMessage => ({
        id: optimisticId,
        role: 'user',
        parts: [textPart(bubbleText || (attachmentRefs.length ? '' : attachments.map(a => a.label).join(', ')))],
        attachmentRefs,
        ...(replayRefs.length ? { replayRefs } : {}),
        ...(submittedText ? { submittedText } : {})
      })

      const releaseBusy = () => {
        releaseSubmitLock()

        if (targetIsCurrentView()) {
          setMutableRef(busyRef, false)
          scope.setBusy(false)
          scope.setAwaitingResponse(false)
        }
      }

      let resolvedTargetProfile: string | undefined

      // Idempotent optimistic insert — re-running with the resolved sessionId
      // after createBackendSessionForSend just overwrites with the same id.
      const seedOptimistic = (sid: string, profile?: string) => {
        if (profile) {
          resolvedTargetProfile = profile
        }

        // Recents jump on send — not stream start, not turn resolve.
        const activity = bubbleText.trim() ? { preview: bubbleText.trim() } : undefined
        touchSessionActivity(sid, activity)

        if (targetStoredSessionId && targetStoredSessionId !== sid) {
          touchSessionActivity(targetStoredSessionId, activity)
        }

        // Discard any buffered streaming deltas from a previously cancelled
        // turn BEFORE clearing `interrupted: false` so stale tokens can never
        // flush into Turn 2's bubble.
        discardQueuedDeltas?.(sid)
        onTurnStart?.(sid)

        updateSessionState(
          sid,
          state => ({
            ...state,
            // A fresh user message may never land after a still-pending
            // assistant bubble — settle any leftover (drop it when empty)
            // before appending, or a stale spinner gets stranded
            // mid-transcript above this message forever.
            messages: state.messages.some(m => m.id === optimisticId)
              ? state.messages
              : [...finalizeInterruptedMessages(state.messages, state.streamId), buildUserMessage()],
            busy: true,
            awaitingResponse: true,
            pendingBranchGroup: null,
            sawAssistantPayload: false,
            streamId: null,
            // Fresh submit = new turn — clear any leftover interrupt flag, else
            // mutateStream/completeAssistantMessage drop every delta of this turn
            // (what made drained-after-interrupt sends go silent).
            interrupted: false,
            turnConfirmedByServer: false,
            turnStartedAt: Date.now()
          }),
          targetStoredSessionId,
          profile ?? resolvedTargetProfile
        )
      }

      // After sync rewrites refs, refresh the optimistic message in place so the
      // transcript shows the resolved @file: ref rather than the local path.
      const rewriteOptimistic = (sid: string) =>
        updateSessionState(
          sid,
          state => ({
            ...state,
            messages: state.messages.map(message => (message.id === optimisticId ? buildUserMessage() : message))
          }),
          targetStoredSessionId,
          resolvedTargetProfile
        )

      const dropOptimistic = (sid: null | string) => {
        if (!sid) {
          if (targetIsCurrentView()) {
            scope.setMessages(current => current.filter(m => m.id !== optimisticId))
          }

          return
        }

        updateSessionState(
          sid,
          state => ({
            ...state,
            messages: state.messages.filter(m => m.id !== optimisticId),
            busy: false,
            awaitingResponse: false,
            pendingBranchGroup: null
          }),
          targetStoredSessionId,
          resolvedTargetProfile
        )
      }

      const abortForSessionSwitch = (optimisticSessionId: null | string): false => {
        dropOptimistic(optimisticSessionId)
        releaseBusy()

        return false
      }

      // Foreground-only state: a background queue drain must never write the
      // selected view's busy/awaiting flags or clear its notifications.
      if (targetIsCurrentView()) {
        if (sessionId) {
          onTurnStart?.(sessionId)
        } else if (activeSessionIdRef.current) {
          onTurnStart?.(activeSessionIdRef.current)
        }

        setMutableRef(busyRef, true)
        scope.setBusy(true)
        scope.setAwaitingResponse(true)
        clearNotifications()
      }

      // A route whose selected/runtime binding is incomplete or cross-wired
      // outranks a stale render-time runtime id (often from the previous
      // profile): force the full routed resume path below. An explicit queued
      // runtime id (background drain) is authoritative and is left untouched.
      if (!options?.sessionId && routedSessionNeedsResume) {
        sessionId = null
      }

      if (sessionId) {
        seedOptimistic(sessionId)
      } else if (targetIsCurrentView()) {
        scope.setMessages(current => [...current, buildUserMessage()])
      }

      if (!sessionId && routedStoredSessionId && routedSessionNeedsResume) {
        // The URL still names a durable conversation, but a profile
        // swap/reconnect left its volatile session binding incomplete or
        // cross-wired. Run the full profile-aware resume path. Creating here
        // would fork a contextless chat against whichever profile is active.
        try {
          await resumeStoredSession(routedStoredSessionId)
        } catch {
          return abortForSessionSwitch(null)
        }

        const routedResumeDrift = sessionDriftReason()

        if (routedResumeDrift) {
          console.warn('[submit-drift-abort]', routedResumeDrift, { phase: 'post-routed-resume' })

          return abortForSessionSwitch(null)
        }

        const recoveredRuntimeId = activeSessionIdRef.current
        const validatedRuntimeId = getRuntimeIdForStoredSession(routedStoredSessionId)

        // Recovery only succeeded when both sides of the cache agree that the
        // live runtime belongs to the durable routed session. A failed profile
        // swap may leave the previous profile's runtime active, while a recycled
        // runtime id may leave a cross-wired stored-session mapping.
        if (
          !recoveredRuntimeId ||
          recoveredRuntimeId !== validatedRuntimeId ||
          selectedStoredSessionIdRef.current !== routedStoredSessionId
        ) {
          return abortForSessionSwitch(null)
        }

        sessionId = recoveredRuntimeId
        seedOptimistic(sessionId)
      }

      if (!sessionId && targetStoredSessionId) {
        // A target stored session exists but its runtime binding is gone (the
        // live session was orphan-reaped, a timeout/reconnect cleared it, or a
        // background queue drain only has the durable id). Continue that target
        // conversation; only a genuine new-chat draft may create a new session.
        let resumedInfoForSeed: SessionRuntimeInfo | undefined
        let appliedPendingModel: PendingSessionModelOverride | undefined

        try {
          // Re-register on the session's OWNING profile — resuming on whichever
          // profile is live would fork the conversation into the wrong DB (#67603).
          const resumeProfile = await resolveSessionProfile(targetStoredSessionId)
          resolvedTargetProfile = normalizeProfileKey(resumeProfile ?? $activeGatewayProfile.get())
          const pendingOverride = getPendingSessionModel(targetStoredSessionId)

          const resumed = await requestGateway<{ info?: SessionRuntimeInfo; session_id: string }>('session.resume', {
            session_id: targetStoredSessionId,
            source: 'desktop',
            omit_messages: true,
            ...(resumeProfile ? { profile: resumeProfile } : {}),
            ...resumeModelOverrideParams(pendingOverride)
          })

          const resumeDrift = sessionDriftReason()

          if (resumeDrift) {
            console.warn('[submit-drift-abort]', resumeDrift, { phase: 'post-resume' })

            return abortForSessionSwitch(sessionId)
          }

          if (resumed?.session_id) {
            sessionId = resumed.session_id
            resumedInfoForSeed = resumed.info

            const latestPending = getPendingSessionModel(targetStoredSessionId) ?? pendingOverride

            if (latestPending) {
              const abortAfterModelSyncFailure = (recoveredRuntimeId: string): false => {
                if (targetIsCurrentView()) {
                  const preservedMessages = $messages.get().filter(m => m.id !== optimisticId)
                  scope.setMessages(current => current.filter(m => m.id !== optimisticId))

                  const fallbackModel = resumedInfoForSeed?.model?.trim() || ''
                  const fallbackProvider = resumedInfoForSeed?.provider?.trim() || ''

                  if (fallbackModel) {
                    setCurrentModel(fallbackModel)
                  }

                  if (fallbackProvider) {
                    setCurrentProvider(fallbackProvider)
                  }

                  if (fallbackModel || fallbackProvider || $sessionStates.get()[recoveredRuntimeId]) {
                    activeSessionIdRef.current = recoveredRuntimeId
                    scope.onRuntimeRecovered?.(recoveredRuntimeId, targetStoredSessionId)
                    updateSessionState(
                      recoveredRuntimeId,
                      state => ({
                        ...state,
                        messages:
                          state.messages.length > 0
                            ? state.messages.filter(m => m.id !== optimisticId)
                            : preservedMessages,
                        ...(fallbackModel ? { model: fallbackModel } : {}),
                        ...(fallbackProvider ? { provider: fallbackProvider } : {}),
                        busy: false,
                        awaitingResponse: false,
                        pendingBranchGroup: null
                      }),
                      targetStoredSessionId,
                      resolvedTargetProfile
                    )
                  }
                }

                releaseBusy()

                return false
              }

              try {
                const sync = await syncResumedSessionModel({
                  desired: latestPending,
                  requestGateway,
                  resumedInfo: resumed.info,
                  runtimeSessionId: sessionId,
                  storedSessionIds: [targetStoredSessionId]
                })

                if (sync.confirmRequired) {
                  if (targetIsCurrentView()) {
                    notify({
                      kind: 'warning',
                      title: copy.modelSwitchFailed,
                      message: sync.confirmMessage || copy.modelSwitchFailed
                    })
                  }

                  return abortAfterModelSyncFailure(sessionId)
                }

                if (sync.applied) {
                  appliedPendingModel = latestPending
                }
              } catch (syncErr) {
                clearPendingSessionModelIfMatches(latestPending, targetStoredSessionId)

                if (isBusySessionModelSwitch(syncErr)) {
                  appliedPendingModel = latestPending
                } else {
                  if (targetIsCurrentView()) {
                    notifyError(syncErr, copy.modelSwitchFailed)
                  }

                  return abortAfterModelSyncFailure(sessionId)
                }
              }
            }
          }
        } catch {
          // A target stored conversation is not a new-chat draft. If its
          // runtime cannot be rebound, stop here rather than silently replacing
          // it with a contextless session (#55578). For a background/queued
          // drain this abort is a no-op on foreground state (both helpers are
          // targetIsCurrentView-guarded) and simply drops the queued send.
          return abortForSessionSwitch(null)
        }

        const resumeSettleDrift = sessionDriftReason()

        if (resumeSettleDrift) {
          console.warn('[submit-drift-abort]', resumeSettleDrift, { phase: 'post-resume-settle' })

          return abortForSessionSwitch(null)
        }

        if (!sessionId) {
          return abortForSessionSwitch(null)
        }

        if (targetIsCurrentView()) {
          activeSessionIdRef.current = sessionId
          scope.onRuntimeRecovered?.(sessionId, targetStoredSessionId)
        }

        seedOptimistic(sessionId, resolvedTargetProfile)

        const syncedModel = appliedPendingModel?.model || resumedInfoForSeed?.model?.trim()
        const syncedProvider = appliedPendingModel?.provider || resumedInfoForSeed?.provider?.trim()

        if (syncedModel || syncedProvider) {
          updateSessionState(
            sessionId,
            state => ({
              ...state,
              ...(syncedModel ? { model: syncedModel } : {}),
              ...(syncedProvider ? { provider: syncedProvider } : {})
            }),
            targetStoredSessionId,
            resolvedTargetProfile
          )
        }
      }

      if (!sessionId) {
        try {
          sessionId = await createBackendSessionForSend(bubbleText)
        } catch (err) {
          dropOptimistic(null)
          releaseBusy()

          if (targetIsCurrentView()) {
            notifyError(err, copy.sessionUnavailable)
          }

          return false
        }

        if (!sessionId) {
          // createBackendSessionForSend returns null when the user switched
          // sessions mid-create (it closes the orphaned session itself) —
          // abort silently. Anything else is a real failure worth a toast.
          const createNullDrift = sessionDriftReason()

          if (createNullDrift) {
            console.warn('[submit-drift-abort]', createNullDrift, { phase: 'post-create-null' })

            return abortForSessionSwitch(null)
          }

          dropOptimistic(null)
          releaseBusy()

          if (targetIsCurrentView()) {
            notify({ kind: 'error', title: copy.sessionUnavailable, message: copy.createSessionFailed })
          }

          return false
        }

        // A successful create re-homes selection + route to the chat it just
        // minted, so the pre-create baseline can't tell our own re-home from
        // a user switch (judging it drift aborted EVERY first send of a new
        // chat: no prompt.submit, no DB row, a stranded route that 404s
        // "Session not found"). The drift signal for this window is the
        // active ref instead: every switch path re-nulls or retargets it
        // synchronously, so it only still equals the id create returned when
        // nobody re-homed since.
        if (activeSessionIdRef.current !== sessionId) {
          return abortForSessionSwitch(sessionId)
        }

        // Re-pin the baseline to the created chat for the rest of the
        // pipeline; the closures (seedOptimistic et al) see the new value.
        startingStoredSessionId = selectedStoredSessionIdRef.current
        startingRouteToken = getRouteToken()

        seedOptimistic(sessionId)
      }

      try {
        const syncAndSubmit = async (targetId: string, pendingAttachments: ComposerAttachment[]): Promise<boolean> => {
          const syncedAttachments = await syncAttachmentsForSubmit(targetId, pendingAttachments, {
            updateComposerAttachments: usingComposerAttachments
          })

          const attachmentsDrift = sessionDriftReason()

          if (attachmentsDrift) {
            console.warn('[submit-drift-abort]', attachmentsDrift, { phase: 'post-attachments' })

            return abortForSessionSwitch(targetId)
          }

          // Rewrite the optimistic message + prompt text with the synced refs so
          // the gateway receives @file: paths that resolve in its workspace.
          // (Images keep their inline base64 preview — see optimisticAttachmentRef.)
          attachmentRefs = syncedAttachments.map(optimisticAttachmentRef).filter((r): r is string => Boolean(r))
          replayRefs = syncedAttachments.map(attachmentDisplayText).filter((r): r is string => Boolean(r))
          const text = buildContextText(syncedAttachments)
          submittedText = options?.displayText ? undefined : text || undefined
          rewriteOptimistic(targetId)

          await withSessionBusyRetry(() =>
            requestGateway(
              'prompt.submit',
              {
                session_id: targetId,
                text,
                ...(interrupted && { interrupted }),
                // A queue drain is a "run after" message, never a live-turn
                // correction. The flag tells the gateway's busy path to hold it for
                // the next turn untouched — without it, losing the settle race
                // (client saw idle, server still unwinding) redirects or interrupts
                // the live turn with text the user explicitly queued.
                ...(options?.fromQueue && { queued: true })
              },
              PROMPT_SUBMIT_REQUEST_TIMEOUT_MS
            )
          )

          return true
        }

        // On sleep/wake or idle-TTL reap the gateway's in-memory session may
        // have been cleared while the desktop app still holds the old session
        // ID. Wrap BOTH attachment sync (`file.attach`) and `prompt.submit` in
        // the same recovery block: if either hits session-not-found or timeout,
        // resume the stored session, clear stale `attachedSessionId` tags,
        // re-sync attachments onto the recovered runtime, and retry once.
        const initialSessionId = sessionId
        let submitErr: unknown = null

        try {
          const submitted = await syncAndSubmit(initialSessionId, attachments)

          if (!submitted) {
            return false
          }
        } catch (firstErr) {
          const recoverStoredSessionId = targetStoredSessionId ?? selectedStoredSessionIdRef.current

          if ((isSessionNotFoundError(firstErr) || isGatewayTimeoutError(firstErr)) && recoverStoredSessionId) {
            // Re-register the session in the gateway and get a fresh live ID.
            // Timeouts recover the same way as "session not found": a starved
            // backend loop (#55578 symptom d) rejects the submit even though
            // the stored session is fine — resume + retry instead of erroring
            // out and losing the session binding.
            const previousSessionId = sessionId
            const previousState = $sessionStates.get()[previousSessionId]
            const pendingOverride = getPendingSessionModel(recoverStoredSessionId)
            const desiredModel: PendingSessionModelOverride | undefined =
              pendingOverride ??
              (previousState?.model?.trim()
                ? {
                    model: previousState.model.trim(),
                    provider: previousState.provider?.trim() ?? ''
                  }
                : undefined)

            const resumeProfile = await resolveSessionProfile(recoverStoredSessionId)

            const resumed = await requestGateway<{ info?: SessionRuntimeInfo; session_id: string }>('session.resume', {
              session_id: recoverStoredSessionId,
              source: 'desktop',
              omit_messages: true,
              ...(resumeProfile ? { profile: resumeProfile } : {}),
              ...resumeModelOverrideParams(desiredModel)
            })

            const resumeRetryDrift = sessionDriftReason()

            if (resumeRetryDrift) {
              console.warn('[submit-drift-abort]', resumeRetryDrift, { phase: 'post-resume-retry' })

              return abortForSessionSwitch(sessionId)
            }

            const recoveredId = resumed?.session_id

            if (recoveredId) {
              const latestDesired = getPendingSessionModel(recoverStoredSessionId) ?? desiredModel
              const recoveredProfile = resumeProfile
                ? normalizeProfileKey(resumeProfile)
                : (previousState?.profile ?? resolvedTargetProfile)

              // Update the active runtime ref BEFORE `updateSessionState` so
              // foreground view sync runs for `recoveredId` instead of being
              // skipped against the dead `previousSessionId`.
              if (targetIsCurrentView()) {
                activeSessionIdRef.current = recoveredId
                scope.onRuntimeRecovered?.(recoveredId, recoverStoredSessionId)
              }

              if (recoveredId !== previousSessionId) {
                if (previousState) {
                  discardQueuedDeltas?.(recoveredId)
                  onTurnStart?.(recoveredId)
                  updateSessionState(
                    recoveredId,
                    state => ({
                      ...previousState,
                      ...(latestDesired
                        ? {
                            model: latestDesired.model,
                            ...(latestDesired.provider ? { provider: latestDesired.provider } : {})
                          }
                        : {}),
                      storedSessionId: recoverStoredSessionId ?? previousState.storedSessionId ?? state.storedSessionId,
                      busy: true,
                      awaitingResponse: true,
                      interrupted: false,
                      turnConfirmedByServer: false,
                      turnStartedAt: Date.now()
                    }),
                    recoverStoredSessionId,
                    recoveredProfile
                  )
                }

                if (!previousState || !previousState.messages.some(m => m.id === optimisticId)) {
                  seedOptimistic(recoveredId, recoveredProfile)
                }

                // Evict the dead runtime entry; `updateSessionState(recoveredId)`
                // above already moved `runtimeIdByStoredSessionIdRef` to
                // `recoveredId`, so `evictSessionRuntime` automatically preserves
                // scroll/journal resources keyed by the live stored session id.
                evictSessionRuntime?.(previousSessionId)

                if (!evictSessionRuntime) {
                  dropSessionState(previousSessionId)
                }
              }

              sessionId = recoveredId

              // Preserve the session's picked model/provider across recovery:
              // if an older backend ignored `session.resume` `model`/`provider`
              // (or a newer pick landed mid-resume), replay `config.set` before
              // `prompt.submit` so the turn cannot revert to a stale DB provider.
              if (latestDesired) {
                const restoreResumedModel = () => {
                  const fallbackModel = resumed.info?.model?.trim()
                  const fallbackProvider = resumed.info?.provider?.trim()

                  if (fallbackModel || fallbackProvider) {
                    updateSessionState(
                      recoveredId,
                      state => ({
                        ...state,
                        ...(fallbackModel ? { model: fallbackModel } : {}),
                        ...(fallbackProvider ? { provider: fallbackProvider } : {})
                      }),
                      recoverStoredSessionId,
                      recoveredProfile
                    )
                  }
                }

                try {
                  const sync = await syncResumedSessionModel({
                    desired: latestDesired,
                    requestGateway,
                    resumedInfo: resumed.info,
                    runtimeSessionId: recoveredId,
                    storedSessionIds: [recoverStoredSessionId]
                  })

                  if (sync.confirmRequired) {
                    restoreResumedModel()

                    if (targetIsCurrentView()) {
                      notify({
                        kind: 'warning',
                        title: copy.modelSwitchFailed,
                        message: sync.confirmMessage || copy.modelSwitchFailed
                      })
                    }

                    return abortForSessionSwitch(recoveredId)
                  }
                } catch (syncErr) {
                  clearPendingSessionModelIfMatches(latestDesired, recoverStoredSessionId)

                  if (!isBusySessionModelSwitch(syncErr)) {
                    restoreResumedModel()
                    submitErr = syncErr
                  }
                }
              }

              if (submitErr === null) {
                const postModelSyncDrift = sessionDriftReason()

                if (postModelSyncDrift) {
                  console.warn('[submit-drift-abort]', postModelSyncDrift, { phase: 'post-resume-model-sync' })

                  return abortForSessionSwitch(recoveredId)
                }

                // Clear stale `attachedSessionId` so staged files/images are
                // re-uploaded onto the recovered runtime instead of referencing
                // the reaped session's workspace.
                const retryAttachments =
                  recoveredId !== previousSessionId
                    ? attachments.map(item =>
                        item.attachedSessionId ? { ...item, attachedSessionId: undefined } : item
                      )
                    : attachments

                const retried = await syncAndSubmit(recoveredId, retryAttachments)

                if (!retried) {
                  return false
                }
              }
            } else {
              submitErr = firstErr
            }
          } else {
            submitErr = firstErr
          }
        }

        if (submitErr !== null) {
          throw submitErr
        }

        if (usingComposerAttachments) {
          scope.clearAttachments()
        }

        // Submit landed — the turn now runs (busy stays true), but the submit
        // window is closed, so release the lock for the next (sequential) send.
        releaseSubmitLock()

        return true
      } catch (err) {
        // A queued drain that raced a not-yet-settled turn gets a transient
        // "session busy" (4009). Drop only this attempt's optimistic user bubble
        // without clearing live busy state, and release only the submit lock so
        // the composer's bounded auto-drain retries cleanly.
        if (options?.fromQueue && isSessionBusyError(err)) {
          releaseSubmitLock()

          if (sessionId) {
            updateSessionState(
              sessionId,
              state => ({
                ...state,
                messages: state.messages.filter(m => m.id !== optimisticId)
              }),
              targetStoredSessionId,
              resolvedTargetProfile
            )
          } else if (targetIsCurrentView()) {
            scope.setMessages(current => current.filter(m => m.id !== optimisticId))
          }

          return false
        }

        releaseBusy()

        const message = inlineErrorMessage(err, copy.promptFailed)

        updateSessionState(
          sessionId,
          state => ({
            ...state,
            messages: [
              ...state.messages,
              {
                id: `assistant-error-${Date.now()}`,
                role: 'assistant',
                parts: [],
                error: message || copy.promptFailed,
                branchGroupId: state.pendingBranchGroup ?? undefined
              }
            ],
            busy: false,
            awaitingResponse: false,
            pendingBranchGroup: null,
            sawAssistantPayload: true
          }),
          targetStoredSessionId,
          resolvedTargetProfile
        )

        if (targetIsCurrentView() && isProviderSetupError(err)) {
          requestDesktopOnboarding(copy.providerCredentialRequired)

          return false
        }

        if (targetIsCurrentView()) {
          notifyError(err, copy.promptFailed)
        }

        return false
      }
    },
    [
      activeSessionIdRef,
      busyRef,
      copy,
      createBackendSessionForSend,
      discardQueuedDeltas,
      evictSessionRuntime,
      getRoutedStoredSessionId,
      getRuntimeIdForStoredSession,
      getRouteToken,
      onTurnStart,
      requestGateway,
      resumeStoredSession,
      scope,
      selectedStoredSessionIdRef,
      syncAttachmentsForSubmit,
      updateSessionState
    ]
  )
}
