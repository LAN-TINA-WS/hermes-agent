import { clearInFlightTurnJournal } from '@/lib/inflight-turn-journal'
import { clearClarifyRequest } from '@/store/clarify'
import { setSessionCompacting } from '@/store/compaction'
import { clearSessionDraft } from '@/store/composer'
import { setComposerActions } from '@/store/composer-actions'
import { dropBrowseState } from '@/store/composer-input-history'
import { clearQueuedPrompts } from '@/store/composer-queue'
import { clearSessionBackground } from '@/store/composer-status'
import { clearSessionGoal } from '@/store/goals'
import { clearPreviewArtifacts } from '@/store/preview-status'
import { clearAllPrompts } from '@/store/prompts'
import { setSessionStalled } from '@/store/session-states'
import { clearSessionSubagents } from '@/store/subagents'
import { dropThreadScrollScope } from '@/store/thread-scroll'
import { clearSessionTodos } from '@/store/todos'
import { setSessionDraftingTool } from '@/store/tool-drafting'
import { setSessionWaitStatus } from '@/store/wait-status'

export interface CleanupSessionResourcesOptions {
  clearQueuesAndDrafts?: boolean
  messagingTranscriptSignatures?: Map<string, string>
  nativeSubagentSessions?: Set<string>
  runtimeIds?: readonly (string | null | undefined)[]
  storedIds?: readonly (string | null | undefined)[]
}

/**
 * Release all per-session stores, ephemeral UI state, and bookkeeping refs
 * associated with evicted, deleted, or archived sessions.
 */
export function cleanupSessionResources({
  clearQueuesAndDrafts = false,
  messagingTranscriptSignatures,
  nativeSubagentSessions,
  runtimeIds = [],
  storedIds = []
}: CleanupSessionResourcesOptions): void {
  const uniqueRuntimeIds = new Set(runtimeIds.filter((id): id is string => Boolean(id)))
  const uniqueStoredIds = new Set(storedIds.filter((id): id is string => Boolean(id)))

  for (const runtimeId of uniqueRuntimeIds) {
    clearSessionTodos(runtimeId)
    clearSessionSubagents(runtimeId)
    clearSessionBackground(runtimeId)
    clearSessionGoal(runtimeId)
    setSessionDraftingTool(runtimeId, '')
    setSessionWaitStatus(runtimeId, null)
    setSessionCompacting(runtimeId, false)
    clearPreviewArtifacts(runtimeId)
    setComposerActions(runtimeId, [])
    clearClarifyRequest(undefined, runtimeId)
    clearAllPrompts(runtimeId)
    dropBrowseState(runtimeId)
    nativeSubagentSessions?.delete(runtimeId)
    messagingTranscriptSignatures?.delete(runtimeId)
  }

  for (const storedId of uniqueStoredIds) {
    clearInFlightTurnJournal(storedId)
    dropBrowseState(storedId)
    dropThreadScrollScope(`tile:${storedId}`)

    if (messagingTranscriptSignatures) {
      for (const key of [...messagingTranscriptSignatures.keys()]) {
        if (key === storedId || key.endsWith(`:${storedId}`)) {
          messagingTranscriptSignatures.delete(key)
        }
      }
    }

    if (clearQueuesAndDrafts) {
      clearQueuedPrompts(storedId)
      clearSessionDraft(storedId)
      setSessionStalled(storedId, false)
    }
  }

  if (clearQueuesAndDrafts) {
    for (const runtimeId of uniqueRuntimeIds) {
      clearQueuedPrompts(runtimeId)
      clearSessionDraft(runtimeId)
    }
  }
}
