import { useStore } from '@nanostores/react'
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { resetBrowseState } from '@/store/composer-input-history'
import {
  $parkedQueueSessions,
  $queuedPromptsBySession,
  getQueuedPrompts,
  MAX_AUTO_DRAIN_ATTEMPTS,
  type QueuedPromptEntry,
  removeQueuedPrompt,
  shouldAutoDrain
} from '@/store/composer-queue'
import { notify } from '@/store/notifications'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import { $sessions, idsShareLineage } from '@/store/session'
import { $sessionStates, $sessionTiles, $workingSessionIds } from '@/store/session-states'

import type { SubmitTextOptions } from './use-prompt-actions/utils'

type SubmitQueuedPrompt = (text: string, options?: SubmitTextOptions) => Promise<boolean> | boolean

interface BackgroundQueueDrainOptions {
  enabled: boolean
  runtimeIdByStoredSessionIdRef: MutableRefObject<Map<string, string>>
  selectedStoredSessionId: string | null
  submitText: SubmitQueuedPrompt
}

const BACKGROUND_DRAIN_RETRY_MS = 750

/**
 * Drain queued prompts for sessions that are not currently rendered by ChatBar.
 *
 * The visible ChatBar owns the interactive queue panel for the selected session.
 * Without this background drain, a prompt queued in Session A can sit forever
 * after the user switches to Session B: the only auto-drain effect lives inside
 * the mounted ChatBar, so Session A's queue is not observed when A is offscreen.
 */
export function useBackgroundQueueDrain({
  enabled,
  runtimeIdByStoredSessionIdRef,
  selectedStoredSessionId,
  submitText
}: BackgroundQueueDrainOptions) {
  const { t } = useI18n()
  const queuedPromptsBySession = useStore($queuedPromptsBySession)
  const parkedQueueSessions = useStore($parkedQueueSessions)
  const workingSessionIds = useStore($workingSessionIds)
  const sessionTiles = useStore($sessionTiles)
  const activeGatewayProfile = useStore($activeGatewayProfile)
  const submitTextRef = useRef(submitText)
  const drainingSessionIdsRef = useRef(new Set<string>())
  const drainFailuresRef = useRef(new Map<string, number>())
  const retryTimersRef = useRef<number[]>([])
  const [retryTick, setRetryTick] = useState(0)

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    submitTextRef.current = submitText
  }, [submitText])

  const scheduleRetry = useCallback(() => {
    if (typeof window === 'undefined') {
      return
    }

    const timer = window.setTimeout(() => {
      retryTimersRef.current = retryTimersRef.current.filter(id => id !== timer)
      setRetryTick(tick => tick + 1)
    }, BACKGROUND_DRAIN_RETRY_MS)

    retryTimersRef.current.push(timer)
  }, [])

  useEffect(
    () => () => {
      for (const timer of retryTimersRef.current) {
        window.clearTimeout(timer)
      }

      retryTimersRef.current = []
    },
    []
  )

  const drainSessionQueue = useCallback(
    (sessionKey: string, entry: QueuedPromptEntry) => {
      if (drainingSessionIdsRef.current.has(sessionKey)) {
        return
      }

      drainingSessionIdsRef.current.add(sessionKey)

      const onFail = () => {
        const failures = (drainFailuresRef.current.get(entry.id) ?? 0) + 1
        drainFailuresRef.current.set(entry.id, failures)

        if (failures >= MAX_AUTO_DRAIN_ATTEMPTS) {
          notify({
            id: `composer-background-queue-stuck-${sessionKey}`,
            kind: 'error',
            title: t.composer.queueStuckTitle,
            message: t.composer.queueStuckBody
          })

          return
        }

        scheduleRetry()
      }

      void Promise.resolve()
        .then(async () => {
          const liveEntry = getQueuedPrompts(sessionKey).find(candidate => candidate.id === entry.id)

          if (!liveEntry) {
            return true
          }

          const sessions = $sessions.get()
          let runtimeSessionId = runtimeIdByStoredSessionIdRef.current.get(sessionKey) ?? null

          if (!runtimeSessionId) {
            for (const [mappedStoredId, mappedRuntimeId] of runtimeIdByStoredSessionIdRef.current.entries()) {
              if (idsShareLineage(sessionKey, mappedStoredId, sessions)) {
                runtimeSessionId = mappedRuntimeId

                break
              }
            }
          }

          const targetStoredId =
            (runtimeSessionId ? $sessionStates.get()[runtimeSessionId]?.storedSessionId : null) ??
            sessions.find(session => idsShareLineage(sessionKey, session.id, sessions))?.id ??
            sessionKey

          const accepted = await Promise.resolve(
            submitTextRef.current(liveEntry.text, {
              attachments: liveEntry.attachments,
              ...(liveEntry.displayText ? { displayText: liveEntry.displayText } : {}),
              fromQueue: true,
              sessionId: runtimeSessionId,
              storedSessionId: targetStoredId
            })
          )

          if (accepted === false) {
            return false
          }

          drainFailuresRef.current.delete(liveEntry.id)
          removeQueuedPrompt(sessionKey, liveEntry.id)
          resetBrowseState(runtimeSessionId)

          return true
        })
        .then(accepted => {
          if (!accepted) {
            onFail()
          }
        })
        .catch(onFail)
        .finally(() => {
          drainingSessionIdsRef.current.delete(sessionKey)
        })
    },
    [runtimeIdByStoredSessionIdRef, scheduleRetry, t]
  )

  useEffect(() => {
    if (!enabled) {
      return
    }

    // Queue keys prefer the lineage root (resolveComposerSessionKey) while
    // $workingSessionIds / selection may hold the compression tip. Strict
    // equality then mis-classifies a busy or selected chat as idle/offscreen.
    const sessions = $sessions.get()
    const states = $sessionStates.get()
    const working = [...workingSessionIds]
    const activeProfileKey = normalizeProfileKey(activeGatewayProfile)

    for (const [sessionKey, entries] of Object.entries(queuedPromptsBySession)) {
      const isSelected =
        Boolean(selectedStoredSessionId) && idsShareLineage(sessionKey, selectedStoredSessionId!, sessions)

      // Open session tiles mount their own ChatBar which drains their queue;
      // draining from here would race the tile's ChatBar and raise false stuck toasts.
      const isTiled = sessionTiles.some(tile => idsShareLineage(sessionKey, tile.storedSessionId, sessions))

      const matchedSession = sessions.find(session => idsShareLineage(sessionKey, session.id, sessions))

      const runtimeForKey =
        runtimeIdByStoredSessionIdRef.current.get(sessionKey) ??
        (matchedSession ? runtimeIdByStoredSessionIdRef.current.get(matchedSession.id) : undefined)

      const ownerProfile = (runtimeForKey ? states[runtimeForKey]?.profile : undefined) ?? matchedSession?.profile
      const isOtherProfile = Boolean(ownerProfile && normalizeProfileKey(ownerProfile) !== activeProfileKey)

      const isBusy = working.some(workingId => idsShareLineage(sessionKey, workingId, sessions))

      if (
        isSelected ||
        isTiled ||
        isOtherProfile ||
        drainingSessionIdsRef.current.has(sessionKey) ||
        !shouldAutoDrain({
          isBusy,
          parked: Boolean(parkedQueueSessions[sessionKey]),
          queueLength: entries.length
        })
      ) {
        continue
      }

      const entry = entries[0]

      if (!entry || (drainFailuresRef.current.get(entry.id) ?? 0) >= MAX_AUTO_DRAIN_ATTEMPTS) {
        continue
      }

      drainSessionQueue(sessionKey, entry)
    }
  }, [
    activeGatewayProfile,
    drainSessionQueue,
    enabled,
    parkedQueueSessions,
    queuedPromptsBySession,
    retryTick,
    runtimeIdByStoredSessionIdRef,
    selectedStoredSessionId,
    sessionTiles,
    workingSessionIds
  ])
}
