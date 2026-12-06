/**
 * Shared rewind/interrupt core for the prompt verbs — the ONE implementation
 * of the submit primitive + the pure message math behind cancel / reload /
 * restore / edit / branch-visibility. Both the primary chat (`index.ts`) and
 * session tiles (`session-tile-actions.ts`) build on these so the two surfaces
 * can't silently diverge (the tile's "sends only once" busy-ref bug was exactly
 * that class of drift). The functions here are PURE — planners compute from a
 * `ChatMessage[]`, optimistic transforms map a `ClientSessionState` to the next
 * — so each caller keeps its own state-write + error-handling wiring.
 */

import type { AppendMessage, ThreadMessage } from '@assistant-ui/react'

import type { ClientSessionState } from '@/app/types'
import { PROMPT_SUBMIT_REQUEST_TIMEOUT_MS } from '@/hermes'
import { translateNow } from '@/i18n'
import {
  branchGroupForUser,
  type ChatMessage,
  chatMessageText,
  isSyntheticNonCountableUserText,
  textPart
} from '@/lib/chat-messages'
import { DATA_IMAGE_URL_RE } from '@/lib/embedded-images'

import {
  appendText,
  isFailedTurnAt,
  isSessionBusyError,
  visibleUserIndexAtOrdinal,
  visibleUserOrdinal,
  withSessionBusyRetry
} from './utils'

type RequestGateway = <T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>

export interface TruncateTargetOptions {
  /** Original persisted prompt text (pre-edit) so the backend can verify the cut target. */
  expectedText?: string
  /** Durable SQLite message row_id for exact backend anchoring across compactions/drift. */
  rowId?: number
}

/**
 * Build `prompt.submit` truncation params. Ordinal 0 truncates to an empty
 * transcript (restore/regenerate the first user turn) — the gateway refuses
 * that edge unless `confirm_empty_truncate` is set, so stale clients cannot
 * silently wipe a session via a leftover ordinal.
 */
export function truncateSubmitParams(
  truncateOrdinal: number | undefined,
  options?: TruncateTargetOptions
): Record<string, unknown> {
  if (truncateOrdinal === undefined && options?.rowId === undefined) {
    return {}
  }

  const expectedText = options?.expectedText?.trim()

  return {
    ...(truncateOrdinal !== undefined ? { truncate_before_user_ordinal: truncateOrdinal } : {}),
    ...(truncateOrdinal === 0 ? { confirm_empty_truncate: true } : {}),
    ...(options?.rowId !== undefined ? { truncate_before_row_id: options.rowId } : {}),
    ...(expectedText ? { truncate_expected_text: expectedText } : {})
  }
}

/**
 * Rewind a turn: `prompt.submit` with an optional `truncate_before_user_ordinal`
 * (drops that user turn + everything after). Idle rewinds submit directly
 * (interrupting an idle agent can leave a stale interrupt flag that cancels the
 * fresh turn); live/stuck turns interrupt first, and a raced "session busy"
 * response interrupts + retries through the shared busy gate.
 */
export async function runRewindSubmit(
  requestGateway: RequestGateway,
  sessionId: string,
  text: string,
  truncateOrdinal: number | undefined,
  interruptFirst: boolean,
  truncateOptions?: TruncateTargetOptions
): Promise<void> {
  const isTruncating = truncateOrdinal !== undefined || truncateOptions?.rowId !== undefined

  const interrupt = async () => {
    try {
      await requestGateway('session.interrupt', { session_id: sessionId })
    } catch {
      // Best-effort. The submit path still gates on the gateway state.
    }
  }

  const submit = async () => {
    const response = await requestGateway<{ status?: string } | null | undefined>(
      'prompt.submit',
      {
        session_id: sessionId,
        text,
        ...truncateSubmitParams(truncateOrdinal, truncateOptions)
      },
      PROMPT_SUBMIT_REQUEST_TIMEOUT_MS
    )

    // Defense against older/raced gateways that route a mid-stream truncating
    // submit into busy-redirect/queue (dropping truncation) instead of 4009:
    // treat queued/redirected as busy so the retry loop waits for idle.
    if (isTruncating && (response?.status === 'queued' || response?.status === 'redirected')) {
      const busyError = new Error(translateNow('chatExtras.rewindQueued')) as Error & { isSessionBusy?: boolean }
      busyError.isSessionBusy = true
      throw busyError
    }
  }

  if (interruptFirst) {
    await interrupt()
  }

  try {
    await submit()
  } catch (err) {
    if (!isSessionBusyError(err)) {
      throw err
    }

    await interrupt()
    await withSessionBusyRetry(submit)
  }
}

/** Cancel/stop finalize: drop empty pending/stream placeholders, un-pend the rest. */
export function finalizeInterruptedMessages(messages: ChatMessage[], streamId?: null | string): ChatMessage[] {
  return messages
    .filter(message => !((message.pending || message.id === streamId) && !chatMessageText(message).trim()))
    .map(message => (message.pending || message.id === streamId ? { ...message, pending: false } : message))
}

/**
 * Append a compact interrupted notice when stopping a turn leaves the
 * transcript ending on an unanswered user prompt (e.g. cancelled during 429
 * retry wait before any assistant output streamed).
 */
export function withInterruptedNoticeIfTrailingUser(messages: ChatMessage[]): ChatMessage[] {
  const lastVisible = [...messages].reverse().find(message => !message.hidden)

  if (!lastVisible || lastVisible.role !== 'user') {
    return messages
  }

  return [
    ...messages,
    {
      id: `system-interrupted-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'system',
      parts: [textPart('Interrupted by user.')],
      timestamp: Math.floor(Date.now() / 1000)
    }
  ]
}

/**
 * Resolve where a steering user message should land during an active turn:
 * before an empty/pre-output assistant placeholder, or after the active reply
 * once it already carries streamed text or completed tool results (matching DB
 * replay order).
 */
export function activeReplyInsertionIndex(messages: ChatMessage[], streamId?: null | string): number {
  const streamIndex = streamId ? messages.findIndex(candidate => candidate.id === streamId) : -1
  const lastUserIndex = messages.map(candidate => candidate.role).lastIndexOf('user')

  const activePendingAssistantIndex = messages.findIndex(
    (candidate, index) => index > lastUserIndex && candidate.role === 'assistant' && Boolean(candidate.pending)
  )

  const targetIndex = streamIndex >= 0 ? streamIndex : activePendingAssistantIndex

  if (targetIndex < 0) {
    return -1
  }

  const target = messages[targetIndex]

  const hasOutput =
    chatMessageText(target).trim().length > 0 ||
    target.parts.some(part => part.type === 'tool-call' && part.result !== undefined)

  return hasOutput ? -1 : targetIndex
}

function isInlineDataRef(ref: string): boolean {
  const trimmed = ref.trim()

  return DATA_IMAGE_URL_RE.test(trimmed) || /^data:/i.test(trimmed)
}

function isQueuedOrCorrectionId(id: string): boolean {
  return (
    id.startsWith('user-queued-') ||
    id.startsWith('user-redirect-queued-') ||
    id.startsWith('user-inflight-correction-')
  )
}

function isSyntheticUserMessage(message: ChatMessage): boolean {
  if (message.role !== 'user') {
    return false
  }

  const text = chatMessageText(message).trim()

  return Boolean(text) && isSyntheticNonCountableUserText(text)
}

function isNonRewindableMessage(message: ChatMessage): boolean {
  return (
    message.rewindable === false ||
    Boolean(message.compacted) ||
    isQueuedOrCorrectionId(message.id) ||
    isSyntheticUserMessage(message)
  )
}

/** True when `messages[userIndex]` is a trailing optimistic user prompt that
 *  failed before reaching backend history (no durable rowId, followed only by
 *  optional system notices and an errored assistant bubble). */
export function isTrailingUnpersistedFailedTurn(messages: readonly ChatMessage[], userIndex: number): boolean {
  const source = messages[userIndex]

  if (!source || source.role !== 'user' || source.rowId !== undefined) {
    return false
  }

  if (!isFailedTurnAt(messages, userIndex)) {
    return false
  }

  return messages
    .slice(userIndex + 1)
    .every(m => m.hidden || m.role === 'system' || (m.role === 'assistant' && Boolean(m.error)))
}

export function isStaleTargetError(err: unknown): boolean {
  return /no longer in session history|not in session history/i.test(err instanceof Error ? err.message : String(err))
}

/** Only allow a non-truncating resend when rewinding/editing a trailing
 *  unpersisted user turn with no real assistant reply yet — never on an earlier
 *  or persisted turn (doing so after compaction would append to the end while
 *  the UI looks truncated). */
export function canFallbackToPlainResend(
  messages: readonly ChatMessage[],
  plan: { isFailedTurn?: boolean; rowId?: number; sourceIndex: number }
): boolean {
  return (
    !plan.isFailedTurn &&
    plan.rowId === undefined &&
    messages
      .slice(plan.sourceIndex + 1)
      .every(m => m.hidden || m.role === 'system' || (m.role === 'assistant' && Boolean(m.error)))
  )
}

function messageReplayText(message: ChatMessage, fallbackText?: string): { expectedText: string; submitText: string } {
  const displayBody = (chatMessageText(message).trim() || fallbackText?.trim() || '').trim()
  const submittedBody = message.submittedText?.trim() || ''
  const cleanSubmitted = submittedBody && !isInlineDataRef(submittedBody) ? submittedBody : ''
  const cleanDisplay = displayBody && !isInlineDataRef(displayBody) ? displayBody : ''

  const replayRefs = (message.replayRefs ?? []).map(ref => ref.trim()).filter(ref => ref && !isInlineDataRef(ref))
  const displayRefs = (message.attachmentRefs ?? []).map(ref => ref.trim()).filter(ref => ref && !isInlineDataRef(ref))
  const refs = replayRefs.length > 0 ? replayRefs : displayRefs

  const baseBody = cleanSubmitted || cleanDisplay
  const extraRefs = refs.filter(ref => !baseBody.includes(ref))
  const submitText = [baseBody, ...extraRefs].filter(Boolean).join('\n').trim()

  const explicitExpected = message.rewindExpectedText?.trim() || ''
  const expectedText =
    (explicitExpected && !isInlineDataRef(explicitExpected) ? explicitExpected : '') ||
    cleanSubmitted ||
    cleanDisplay ||
    submitText

  return { expectedText, submitText }
}

// ---------------------------------------------------------------------------
// Reload (regenerate)
// ---------------------------------------------------------------------------

export interface ReloadPlan {
  branchGroupId: string
  expectedText: string
  isFailedTurn: boolean
  rowId?: number
  text: string
  truncateOrdinal: number | undefined
  userIndex: number
}

/** The user turn to re-run for a reload from `parentId` (or the last turn). */
export function planReload(messages: ChatMessage[], parentId: null | string): null | ReloadPlan {
  const parentIndex = parentId ? messages.findIndex(m => m.id === parentId) : messages.length - 1

  const userBack =
    parentIndex >= 0 ? [...messages.slice(0, parentIndex + 1)].reverse().findIndex(m => m.role === 'user') : -1

  if (userBack < 0) {
    return null
  }

  const userIndex = parentIndex - userBack
  const userMessage = messages[userIndex]

  if (!userMessage || isNonRewindableMessage(userMessage)) {
    return null
  }

  const isFailedTurn = isTrailingUnpersistedFailedTurn(messages, userIndex)

  if (userMessage.rowId === undefined && isFailedTurnAt(messages, userIndex) && !isFailedTurn) {
    return null
  }

  const { expectedText, submitText } = messageReplayText(userMessage)

  if (!submitText) {
    return null
  }

  const targetAssistant =
    parentId && messages[parentIndex]?.role === 'assistant'
      ? messages[parentIndex]
      : messages.slice(userIndex + 1).find(m => m.role === 'assistant')

  return {
    branchGroupId: targetAssistant?.branchGroupId ?? branchGroupForUser(userMessage),
    expectedText,
    isFailedTurn,
    rowId: isFailedTurn ? undefined : userMessage.rowId,
    text: submitText,
    truncateOrdinal: isFailedTurn ? undefined : visibleUserOrdinal(messages, userIndex),
    userIndex
  }
}

/** Optimistic reload state: keep the user turn (clearing its soon-to-be-replaced
 *  durable rowId so a subsequent rewind never sends a soft-deleted id), hide
 *  the branch's assistants. */
export function applyReloadOptimistic(state: ClientSessionState, plan: ReloadPlan): ClientSessionState {
  const nextUserIndex = state.messages.findIndex((m, i) => i > plan.userIndex && m.role === 'user')
  const end = nextUserIndex < 0 ? state.messages.length : nextUserIndex
  const userMessage = state.messages[plan.userIndex]

  const keptPrefix = userMessage
    ? [...state.messages.slice(0, plan.userIndex), { ...userMessage, rowId: undefined }]
    : state.messages.slice(0, plan.userIndex + 1)

  return {
    ...state,
    awaitingResponse: true,
    busy: true,
    interimBoundaryPending: false,
    interrupted: false,
    messages: [
      ...keptPrefix,
      ...state.messages
        .slice(plan.userIndex + 1, end)
        .map(m => (m.role === 'assistant' ? { ...m, branchGroupId: plan.branchGroupId, hidden: true } : m))
    ],
    pendingBranchGroup: plan.branchGroupId,
    sawAssistantPayload: false,
    streamId: null,
    turnConfirmedByServer: false,
    turnStartedAt: Date.now()
  }
}

// ---------------------------------------------------------------------------
// Restore (rewind checkpoint)
// ---------------------------------------------------------------------------

export interface RestoreTarget {
  text?: string
  userOrdinal?: null | number
}

export interface RestorePlan {
  expectedText: string
  isFailedTurn: boolean
  rowId?: number
  sourceIndex: number
  text: string
  truncateOrdinal: number | undefined
}

/** Resolve the user turn to rewind to; throws with a user-facing reason. */
export function planRestore(messages: ChatMessage[], messageId: string, target?: RestoreTarget): RestorePlan {
  const idIndex = messages.findIndex(m => m.id === messageId && m.role === 'user')

  let fallbackIndex =
    target?.userOrdinal === null || target?.userOrdinal === undefined
      ? -1
      : visibleUserIndexAtOrdinal(messages, target.userOrdinal)

  // If the clicked id was stale AND the transcript is windowed, `target.userOrdinal`
  // is relative to the windowed tail rather than full `$messages`. When `target.text`
  // disagrees with `fallbackIndex`, prefer a unique exact-text match in `$messages`
  // — and fail closed (-1) if ambiguous/missing so we never silently slice an
  // unrelated earlier turn via a window-relative ordinal.
  const targetText = target?.text?.trim() || ''

  if (idIndex < 0) {
    if (targetText) {
      const fallbackMatchesText = fallbackIndex >= 0 && chatMessageText(messages[fallbackIndex]).trim() === targetText

      if (!fallbackMatchesText) {
        const textMatches = messages.reduce<number[]>((acc, message, idx) => {
          if (
            message.role === 'user' &&
            !message.hidden &&
            !isNonRewindableMessage(message) &&
            chatMessageText(message).trim() === targetText
          ) {
            acc.push(idx)
          }

          return acc
        }, [])

        fallbackIndex = textMatches.length === 1 ? textMatches[0] : -1
      }
    } else if (fallbackIndex >= 0 && chatMessageText(messages[fallbackIndex]).trim() !== '') {
      fallbackIndex = -1
    }
  }

  const sourceIndex = idIndex >= 0 ? idIndex : fallbackIndex
  const source = messages[sourceIndex]

  if (!source || source.role !== 'user') {
    throw new Error(translateNow('chatExtras.rewindMessageNotFound'))
  }

  if (isQueuedOrCorrectionId(source.id) || isSyntheticUserMessage(source)) {
    throw new Error(translateNow('chatExtras.rewindMessageNotFound'))
  }

  if (source.rewindable === false || source.compacted) {
    throw new Error(translateNow('notifications.errors.rewindCompactedOrArchived'))
  }

  const isFailedTurn = isTrailingUnpersistedFailedTurn(messages, sourceIndex)

  if (source.rowId === undefined && isFailedTurnAt(messages, sourceIndex) && !isFailedTurn) {
    throw new Error(translateNow('chatExtras.rewindMessageNotFound'))
  }

  const { expectedText, submitText } = messageReplayText(source, target?.text)

  if (!submitText) {
    throw new Error(translateNow('chatExtras.rewindEmptyMessage'))
  }

  // ALWAYS compute the ordinal against the FULL `$messages` array once
  // `sourceIndex` is resolved. `target.userOrdinal` comes from `assistant-ui`'s
  // `s.thread.messages`, which is a windowed tail slice on long sessions — using
  // it directly silently slices the wrong turn or wipes the whole session (ordinal 0).
  const truncateOrdinal = isFailedTurn ? undefined : visibleUserOrdinal(messages, sourceIndex)

  return {
    expectedText,
    isFailedTurn,
    rowId: isFailedTurn ? undefined : source.rowId,
    sourceIndex,
    text: submitText,
    truncateOrdinal
  }
}

// ---------------------------------------------------------------------------
// Edit (revert + resubmit with new text)
// ---------------------------------------------------------------------------

export interface EditPlan {
  editedMessage: ChatMessage
  expectedText: string
  isFailedTurn: boolean
  rowId?: number
  sourceIndex: number
  text: string
  truncateOrdinal: number | undefined
}

/** Resolve the edited user turn, or null when nothing changed / invalid. */
export function planEdit(messages: ChatMessage[], edited: AppendMessage): EditPlan | null {
  const sourceId = edited.sourceId || edited.parentId
  const text = appendText(edited)

  if (!sourceId || !text || edited.role !== 'user') {
    return null
  }

  let sourceIndex = messages.findIndex(m => m.id === sourceId)

  // If hydration rotated the edited user message's id (`user-*` -> `row-*-user`)
  // while the inline edit composer was open, anchor from `parentId` (the
  // immediately preceding message) to find the next visible user message.
  if (sourceIndex < 0 && edited.sourceId && edited.parentId) {
    const parentIndex = messages.findIndex(m => m.id === edited.parentId)

    if (parentIndex >= 0) {
      for (let i = parentIndex + 1; i < messages.length; i += 1) {
        const candidate = messages[i]

        if (candidate.hidden || candidate.role === 'system') {
          continue
        }

        if (candidate.role === 'user' && !isNonRewindableMessage(candidate)) {
          sourceIndex = i
        }

        break
      }
    }
  }

  const source = messages[sourceIndex]

  if (!source || source.role !== 'user' || isNonRewindableMessage(source) || chatMessageText(source).trim() === text) {
    return null
  }

  // Trailing unpersisted failed turn: the optimistic user msg never reached the
  // gateway, so a truncate-by-ordinal would 4018 — resubmit plainly instead.
  const isFailedTurn = isTrailingUnpersistedFailedTurn(messages, sourceIndex)

  if (source.rowId === undefined && isFailedTurnAt(messages, sourceIndex) && !isFailedTurn) {
    return null
  }

  const { expectedText } = messageReplayText(source)

  // Drop old out-of-band attachmentRefs (including inline `data:` image URLs)
  // that the edited prompt text does not resubmit.
  const keptAttachmentRefs = source.attachmentRefs?.filter(ref => {
    const trimmed = ref.trim()

    return Boolean(trimmed) && !isInlineDataRef(trimmed) && text.includes(trimmed)
  })

  return {
    editedMessage: {
      ...source,
      parts: [textPart(text)],
      rowId: undefined,
      submittedText: undefined,
      rewindExpectedText: undefined,
      replayRefs: undefined,
      attachmentRefs: keptAttachmentRefs?.length ? keptAttachmentRefs : undefined
    },
    expectedText,
    isFailedTurn,
    rowId: isFailedTurn ? undefined : source.rowId,
    sourceIndex,
    text,
    truncateOrdinal: isFailedTurn ? undefined : visibleUserOrdinal(messages, sourceIndex)
  }
}

/** Optimistic rewind-to state for restore/edit: drop everything after the
 *  source turn (edit swaps in the edited message; restore keeps the original),
 *  and clear `rowId` on the resubmitted user message because the backend soft-
 *  deletes/replaces that row and inserts a fresh AUTOINCREMENT id.
 *  Pass `holdInterrupted: true` when interrupting an active turn so late
 *  stream deltas/completion from the cancelled turn are dropped until the
 *  fresh rewound submit is accepted by the gateway. */
export function applyRewindOptimistic(
  state: ClientSessionState,
  sourceIndex: number,
  editedMessage?: ChatMessage,
  holdInterrupted = false
): ClientSessionState {
  const sourceMessage = state.messages[sourceIndex]

  const keptMessage = editedMessage
    ? { ...editedMessage, rowId: undefined }
    : sourceMessage
      ? { ...sourceMessage, rowId: undefined }
      : undefined

  return {
    ...state,
    awaitingResponse: true,
    busy: true,
    interimBoundaryPending: false,
    interrupted: holdInterrupted,
    messages: keptMessage
      ? [...state.messages.slice(0, sourceIndex), keptMessage]
      : state.messages.slice(0, sourceIndex + 1),
    pendingBranchGroup: null,
    sawAssistantPayload: false,
    streamId: null,
    turnConfirmedByServer: false,
    turnStartedAt: Date.now()
  }
}

// ---------------------------------------------------------------------------
// Branch visibility (assistant-ui hides non-active branches)
// ---------------------------------------------------------------------------

/** Sync each assistant branch message's `hidden` to what the thread renders. */
export function applyBranchVisibility(state: ClientSessionState, next: readonly ThreadMessage[]): ClientSessionState {
  const visibleIds = new Set(next.map(m => m.id))
  let changed = false

  const messages = state.messages.map(message => {
    if (message.role !== 'assistant' || !message.branchGroupId) {
      return message
    }

    const hidden = !visibleIds.has(message.id)

    if (message.hidden === hidden) {
      return message
    }

    changed = true

    return { ...message, hidden }
  })

  return changed ? { ...state, messages } : state
}
