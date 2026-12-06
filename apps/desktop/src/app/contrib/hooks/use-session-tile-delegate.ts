import { useEffect } from 'react'

import { getSessionMessages, PROMPT_SUBMIT_REQUEST_TIMEOUT_MS } from '@/hermes'
import { toChatMessages } from '@/lib/chat-messages'
import { isBusySessionModelSwitch } from '@/lib/gateway-rpc'
import {
  clearPendingSessionModelIfMatches,
  getPendingSessionModel,
  resumeModelOverrideParams,
  syncResumedSessionModel
} from '@/store/pending-session-model'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import { publishSessionState, setSessionTileDelegate } from '@/store/session-states'
import type { SessionResumeResponse } from '@/types/hermes'

import type { usePromptActions } from '../../session/hooks/use-prompt-actions'
import {
  appendLiveSessionProjection,
  applyRuntimeInfo,
  resolveSessionProfile
} from '../../session/hooks/use-session-actions/utils'
import type { useSessionStateCache } from '../../session/hooks/use-session-state-cache'
import type { GatewayRequester } from '../types'

type SessionStateCache = ReturnType<typeof useSessionStateCache>

interface SessionTileDelegateParams {
  archiveSession: (storedSessionId: string) => Promise<unknown>
  branchStoredSession: (storedSessionId: string) => Promise<unknown>
  discardQueuedDeltas?: (runtimeId: string) => void
  evictSessionRuntime?: SessionStateCache['evictSessionRuntime']
  executeSlashCommand: ReturnType<typeof usePromptActions>['executeSlashCommand']
  removeSession: (storedSessionId: string) => Promise<unknown>
  requestGateway: GatewayRequester
  runtimeIdByStoredSessionIdRef: SessionStateCache['runtimeIdByStoredSessionIdRef']
  sessionStateByRuntimeIdRef: SessionStateCache['sessionStateByRuntimeIdRef']
  updateSessionState: SessionStateCache['updateSessionState']
}

/**
 * Publishes the session-tile delegate: resume / submit / interrupt / slash for
 * tiled sessions WITHOUT touching the primary view ($activeSessionId /
 * $messages stay the main thread's). Resume reuses a live runtime binding when
 * one exists (incl. the main thread's own session); a cold tile binds +
 * hydrates the cache, which publishSessionState mirrors to the tile.
 */
export function useSessionTileDelegate({
  archiveSession,
  branchStoredSession,
  discardQueuedDeltas,
  evictSessionRuntime,
  executeSlashCommand,
  removeSession,
  requestGateway,
  runtimeIdByStoredSessionIdRef,
  sessionStateByRuntimeIdRef,
  updateSessionState
}: SessionTileDelegateParams): void {
  useEffect(() => {
    setSessionTileDelegate({
      archiveSession: async storedSessionId => {
        await archiveSession(storedSessionId)
      },
      branchSession: async storedSessionId => {
        await branchStoredSession(storedSessionId)
      },
      deleteSession: async storedSessionId => {
        await removeSession(storedSessionId)
      },
      discardQueuedDeltas: runtimeId => {
        discardQueuedDeltas?.(runtimeId)
      },
      evictRuntime: runtimeId => {
        evictSessionRuntime?.(runtimeId)
      },
      executeSlash: async (rawCommand, sessionId) => {
        await executeSlashCommand(rawCommand, { sessionId })
      },
      interruptSession: async runtimeId => {
        await requestGateway('session.interrupt', { session_id: runtimeId })
      },
      resumeTile: async storedSessionId => {
        const existing = runtimeIdByStoredSessionIdRef.current.get(storedSessionId)
        const cached = existing ? sessionStateByRuntimeIdRef.current.get(existing) : undefined

        if (existing && cached?.storedSessionId === storedSessionId) {
          publishSessionState(existing, cached)

          return existing
        }

        // Resolve the owning profile before binding a runtime. A tile can open a
        // session from any profile, not just the active one; resuming (or
        // reading messages) without a profile lets the gateway fall back to the
        // launch-profile DB and fork the conversation into the wrong profile —
        // the same cross-profile bleed the recovery resumes had (#67603).
        const profile = await resolveSessionProfile(storedSessionId)
        const resolvedProfile = normalizeProfileKey(profile ?? $activeGatewayProfile.get())
        const pendingOverride = getPendingSessionModel(storedSessionId)

        const [prefetch, resumed] = await Promise.all([
          getSessionMessages(storedSessionId, profile).catch(() => null),
          requestGateway<SessionResumeResponse>('session.resume', {
            session_id: storedSessionId,
            cols: 96,
            omit_messages: true,
            ...(profile ? { profile } : {}),
            ...resumeModelOverrideParams(pendingOverride)
          })
        ])

        const runtimeId = resumed?.session_id

        if (!runtimeId) {
          throw new Error('resume returned no session id')
        }

        const effectiveStoredId = resumed?.session_key || resumed?.resumed || storedSessionId
        const latestPending =
          getPendingSessionModel(storedSessionId) ?? getPendingSessionModel(effectiveStoredId) ?? pendingOverride

        let effectiveInfo = resumed?.info

        if (latestPending) {
          try {
            const sync = await syncResumedSessionModel({
              desired: latestPending,
              requestGateway,
              resumedInfo: resumed?.info,
              runtimeSessionId: runtimeId,
              storedSessionIds: [storedSessionId, effectiveStoredId]
            })

            if (sync.applied) {
              effectiveInfo = {
                ...(resumed?.info ?? {}),
                model: latestPending.model,
                ...(latestPending.provider ? { provider: latestPending.provider } : {})
              }
            }
          } catch (syncErr) {
            clearPendingSessionModelIfMatches(latestPending, storedSessionId, effectiveStoredId)

            if (isBusySessionModelSwitch(syncErr)) {
              effectiveInfo = {
                ...(resumed?.info ?? {}),
                model: latestPending.model,
                ...(latestPending.provider ? { provider: latestPending.provider } : {})
              }
            }
          }
        }

        let effectiveMessages = prefetch?.messages ?? resumed?.messages ?? []

        if (!prefetch && resumed?.messages_omitted && effectiveMessages.length === 0) {
          try {
            const full = await requestGateway<SessionResumeResponse>('session.activate', {
              session_id: runtimeId,
              cols: 96,
              omit_messages: false
            })

            if (full?.messages?.length) {
              effectiveMessages = full.messages
            }
          } catch {
            // Keep fallback empty list if WS full fetch also fails.
          }
        }

        const tipSessionId = prefetch?.session_id || resumed?.session_key || resumed?.resumed || storedSessionId
        const hydratedBase = toChatMessages(effectiveMessages, tipSessionId)

        const hydratedMessages =
          resumed?.inflight || resumed?.queued ? appendLiveSessionProjection(hydratedBase, resumed) : hydratedBase

        const runtimeInfo = applyRuntimeInfo(effectiveInfo, { foreground: false })
        const tileRunning = Boolean(resumed?.running ?? resumed?.info?.running)

        updateSessionState(
          runtimeId,
          state => ({
            ...state,
            ...(runtimeInfo ?? {}),
            busy: tileRunning,
            messages: state.messages.length > 0 ? state.messages : hydratedMessages,
            profile: resolvedProfile,
            turnConfirmedByServer: tileRunning
          }),
          resumed?.session_key || resumed?.resumed || storedSessionId,
          resolvedProfile
        )

        return runtimeId
      },
      submitToSession: async (runtimeId, text) => {
        await requestGateway('prompt.submit', { session_id: runtimeId, text }, PROMPT_SUBMIT_REQUEST_TIMEOUT_MS)
      },
      updateSession: (runtimeId, updater, storedSessionId, profile) =>
        updateSessionState(runtimeId, updater, storedSessionId, profile)
    })
  }, [
    archiveSession,
    branchStoredSession,
    discardQueuedDeltas,
    evictSessionRuntime,
    executeSlashCommand,
    removeSession,
    requestGateway,
    runtimeIdByStoredSessionIdRef,
    sessionStateByRuntimeIdRef,
    updateSessionState
  ])
}
