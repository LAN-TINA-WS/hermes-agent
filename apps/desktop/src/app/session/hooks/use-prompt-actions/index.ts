import type { AppendMessage, ThreadMessage } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { type MutableRefObject, useCallback, useEffect, useRef } from 'react'

import { PROMPT_SUBMIT_REQUEST_TIMEOUT_MS, transcribeAudio } from '@/hermes'
import { translateNow, useI18n } from '@/i18n'
import { stripAnsi } from '@/lib/ansi'
import { type ChatMessage, textPart } from '@/lib/chat-messages'
import { pathLabel, SLASH_COMMAND_RE } from '@/lib/chat-runtime'
import { sanitizeComposerInput } from '@/lib/composer-input-sanitize'
import { triggerHaptic } from '@/lib/haptics'
import { clearInFlightTurnJournal } from '@/lib/inflight-turn-journal'
import { setMutableRef } from '@/lib/mutable-ref'
import { normalize } from '@/lib/text'
import { clearClarifyRequest } from '@/store/clarify'
import {
  $composerAttachments,
  type ComposerAttachment,
  setComposerAttachmentUploadState,
  updateComposerAttachment
} from '@/store/composer'
import { resetSessionBackground } from '@/store/composer-status'
import { clearNotifications, notify, notifyError } from '@/store/notifications'
import { clearPreviewArtifacts } from '@/store/preview-status'
import { clearAllPrompts } from '@/store/prompts'
import {
  $busy,
  $connection,
  $currentCwd,
  $messages,
  setActiveSessionId,
  setAwaitingResponse,
  setBusy,
  setMessages,
  setTurnStartedAt
} from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { pruneDelegateFallbackSubagents, pruneFinishedSessionSubagents } from '@/store/subagents'
import { clearSessionTodos } from '@/store/todos'
import { setSessionDraftingTool } from '@/store/tool-drafting'
import { setSessionWaitStatus } from '@/store/wait-status'

import type {
  ClientSessionState,
  FileAttachResponse,
  HandoffFailResponse,
  HandoffRequestResponse,
  HandoffStateResponse,
  ImageAttachResponse,
  SessionRedirectResponse
} from '../../../types'
import { resolveSessionProfile } from '../use-session-actions/utils'

import {
  activeReplyInsertionIndex,
  applyBranchVisibility,
  applyReloadOptimistic,
  applyRewindOptimistic,
  canFallbackToPlainResend,
  finalizeInterruptedMessages,
  isStaleTargetError,
  planEdit,
  planReload,
  planRestore,
  runRewindSubmit,
  truncateSubmitParams,
  type TruncateTargetOptions,
  withInterruptedNoticeIfTrailingUser
} from './rewind'
import { useSlashCommand } from './slash'
import { useSubmitPrompt } from './submit'
import {
  _submitInFlight,
  blobToDataUrl,
  canonicalSubmitLockKey,
  delay,
  friendlyRemoteAttachError,
  type GatewayRequest,
  inlineErrorMessage,
  isSessionNotFoundError,
  readFileDataUrlForAttach,
  readImageForRemoteAttach,
  type SubmitTextOptions
} from './utils'

interface HandoffResult {
  ok: boolean
  error?: string
}

const WINDOWS_ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/
const POSIX_ABSOLUTE_PATH_RE = /^\/(?!\/)/

// `mode: local` means the gateway was launched locally, not necessarily that
// Electron and the gateway share a filesystem. Windows Desktop can front a
// WSL/Docker backend whose cwd is POSIX, so a Windows host path must cross the
// boundary as bytes just like a remote attachment.
function attachmentPathNeedsUpload(path: string, backendCwd?: null | string): boolean {
  return WINDOWS_ABSOLUTE_PATH_RE.test(path.trim()) && POSIX_ABSOLUTE_PATH_RE.test(backendCwd?.trim() || '')
}

/**
 * Stage one file/image attachment into the session workspace and return the
 * attachment rewritten with the gateway-side ref. Attachments upload their
 * bytes for remote gateways and local cross-filesystem backends; otherwise the
 * gateway receives the shared local path. Throws on failure so callers can
 * surface an error. Shared by submit-time sync, the eager drop-time upload, and
 * the message-edit composer drop — keep them in lockstep.
 */
export async function uploadComposerAttachment(
  attachment: ComposerAttachment,
  opts: { backendCwd?: null | string; remote: boolean; requestGateway: GatewayRequest; sessionId: string }
): Promise<ComposerAttachment> {
  const { backendCwd, remote, requestGateway, sessionId } = opts
  const path = attachment.path ?? ''
  const label = attachment.label || pathLabel(path)
  const uploadBytes = remote || attachmentPathNeedsUpload(path, backendCwd)

  if (attachment.kind === 'image') {
    let result: ImageAttachResponse

    if (uploadBytes) {
      let payload: Awaited<ReturnType<typeof readImageForRemoteAttach>>

      try {
        payload = await readImageForRemoteAttach(path)
      } catch (err) {
        throw friendlyRemoteAttachError(err, label)
      }

      if (!payload) {
        throw new Error(translateNow('composerExtras.readItemFailed', label))
      }

      result = await requestGateway<ImageAttachResponse>('image.attach_bytes', {
        session_id: sessionId,
        content_base64: payload.contentBase64,
        filename: payload.filename
      })
    } else {
      result = await requestGateway<ImageAttachResponse>('image.attach', {
        path,
        session_id: sessionId
      })
    }

    if (!result.attached) {
      throw new Error(result.message || translateNow('composerExtras.attachItemFailed', label))
    }

    const attachedPath = result.path || path

    return {
      ...attachment,
      attachedSessionId: sessionId,
      label: attachedPath ? pathLabel(attachedPath) : attachment.label,
      path: attachedPath,
      uploadState: undefined
    }
  }

  // Non-image file.
  let dataUrl: string | null = null

  if (uploadBytes) {
    try {
      dataUrl = await readFileDataUrlForAttach(path)
    } catch (err) {
      throw friendlyRemoteAttachError(err, label)
    }

    if (!dataUrl) {
      throw new Error(translateNow('composerExtras.readItemFailed', label))
    }
  }

  const result = await requestGateway<FileAttachResponse>('file.attach', {
    name: label,
    path,
    session_id: sessionId,
    ...(dataUrl ? { data_url: dataUrl } : {})
  })

  if (!result.attached || !result.ref_text) {
    throw new Error(result.message || translateNow('composerExtras.attachItemFailed', label))
  }

  return {
    ...attachment,
    attachedSessionId: sessionId,
    refText: result.ref_text,
    uploadState: undefined
  }
}

interface PromptActionsOptions {
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  busyRef: MutableRefObject<boolean>
  branchCurrentSession: (messageId?: string, targetRuntimeId?: string | null) => Promise<boolean>
  createBackendSessionForSend: (preview?: string | null) => Promise<string | null>
  discardQueuedDeltas?: (sessionId: string) => void
  evictSessionRuntime?: (runtimeId: string, options?: { preserveStoredResources?: boolean }) => void
  getRoutedStoredSessionId: () => null | string
  getRuntimeIdForStoredSession: (storedSessionId: string) => null | string
  getRouteToken: () => string
  handleSkinCommand: (arg: string) => string
  openMemoryGraph: () => void
  openNewSessionTile?: (options?: { cwd?: null | string; listed?: boolean }) => Promise<void>
  refreshSessions: () => Promise<void>
  requestGateway: <T>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>
  resumeStoredSession: (storedSessionId: string) => Promise<void> | void
  selectedStoredSessionIdRef: MutableRefObject<string | null>
  startFreshSessionDraft: () => void
  sttEnabled: boolean
  updateSessionState: (
    sessionId: string,
    updater: (state: ClientSessionState) => ClientSessionState,
    storedSessionId?: string | null
  ) => ClientSessionState
}

/** Everything a slash handler needs about the invocation it's serving. */

interface RestoreMessageTarget {
  text?: string
  userOrdinal?: number | null
}

export function usePromptActions({
  activeSessionId,
  activeSessionIdRef,
  busyRef,
  branchCurrentSession,
  createBackendSessionForSend,
  discardQueuedDeltas,
  evictSessionRuntime,
  getRoutedStoredSessionId,
  getRuntimeIdForStoredSession,
  getRouteToken,
  handleSkinCommand,
  openMemoryGraph,
  openNewSessionTile,
  refreshSessions,
  requestGateway,
  resumeStoredSession,
  selectedStoredSessionIdRef,
  startFreshSessionDraft,
  sttEnabled,
  updateSessionState
}: PromptActionsOptions) {
  const { t } = useI18n()
  const copy = t.desktop

  const appendSessionTextMessage = useCallback(
    (
      sessionId: string,
      role: ChatMessage['role'],
      text: string,
      storedSessionId?: string | null,
      options: { insertBeforeActiveReply?: boolean } = {}
    ) => {
      // Strip ANSI: slash-command output from the backend worker carries SGR
      // color codes (e.g. "Unknown command" in red). The ESC byte is invisible
      // in the chat panel, so without this the `[1;31m…[0m` payload leaks as
      // literal text.
      const body = stripAnsi(text).trim()

      if (!body) {
        return
      }

      const messageId = `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

      updateSessionState(
        sessionId,
        state => {
          const message: ChatMessage = {
            id: messageId,
            role,
            parts: [textPart(body)]
          }

          const insertionIndex = options.insertBeforeActiveReply
            ? activeReplyInsertionIndex(state.messages, state.streamId)
            : -1

          const messages =
            insertionIndex >= 0
              ? [...state.messages.slice(0, insertionIndex), message, ...state.messages.slice(insertionIndex)]
              : [...state.messages, message]

          return { ...state, messages }
        },
        storedSessionId ?? selectedStoredSessionIdRef.current
      )

      return messageId
    },
    [selectedStoredSessionIdRef, updateSessionState]
  )

  // In-flight drop-time eager uploads, keyed by attachment id. Submit joins
  // these before re-uploading so a drop-then-immediately-Enter can't fire
  // file.attach twice and stage duplicate copies on the gateway.
  const eagerUploadInFlight = useRef<Map<string, Promise<void>>>(new Map())

  const syncAttachmentsForSubmit = useCallback(
    async (
      sessionId: string,
      attachments: ComposerAttachment[],
      options: { updateComposerAttachments?: boolean } = {}
    ): Promise<ComposerAttachment[]> => {
      const updateComposerAttachments = options.updateComposerAttachments ?? true
      const remote = $connection.get()?.mode === 'remote'
      const synced: ComposerAttachment[] = []

      for (const original of attachments) {
        let attachment = original

        // Join a drop-time eager upload still in flight for this attachment
        // before deciding anything — otherwise submit and the eager task both
        // call file.attach and stage duplicate files. After it settles, take the
        // store's updated copy (its gateway ref, or its failure) over the stale
        // pre-upload snapshot.
        const inFlight = eagerUploadInFlight.current.get(attachment.id)

        if (inFlight) {
          await inFlight
          attachment = $composerAttachments.get().find(item => item.id === attachment.id) ?? attachment
        }

        // Already-synced or pathless refs (terminal, url, etc.) pass through.
        // A drop-time eager upload may already have staged this one (matching
        // attachedSessionId) — don't re-upload it.
        if (!attachment.path || attachment.attachedSessionId === sessionId) {
          synced.push(attachment)

          continue
        }

        if (attachment.kind === 'image' || attachment.kind === 'file') {
          const nextAttachment = await uploadComposerAttachment(attachment, {
            backendCwd: $currentCwd.get(),
            remote,
            requestGateway,
            sessionId
          })

          // Update-only: never resurrect a chip the user removed mid-upload.
          if (updateComposerAttachments) {
            updateComposerAttachment(nextAttachment)
          }

          synced.push(nextAttachment)

          continue
        }

        synced.push(attachment)
      }

      return synced
    },
    [requestGateway]
  )

  // Stage a freshly dropped file as soon as it lands (when a session already
  // exists), so the upload runs while the user is still typing rather than
  // stalling the send. The card shows a spinner via `uploadState`; on success
  // the chip carries its gateway-side ref so submit skips re-uploading.
  //
  // Images are intentionally NOT eager-uploaded: attachImagePath adds the chip
  // and then fills in `previewUrl` (the base64 thumbnail) on a second tick, so
  // an eager upload would race that write — clobbering the thumbnail and
  // swapping `path` to a gateway path the local preview can't read. Images are
  // small and still byte-upload at submit via image.attach_bytes.
  const eagerlyUploadAttachment = useCallback(
    async (sessionId: string, attachment: ComposerAttachment) => {
      const remote = $connection.get()?.mode === 'remote'

      setComposerAttachmentUploadState(attachment.id, 'uploading')

      try {
        // Update-only: if the user removed the chip while this was uploading,
        // don't resurrect it — just drop the staged result on the floor.
        updateComposerAttachment(
          await uploadComposerAttachment(attachment, {
            backendCwd: $currentCwd.get(),
            remote,
            requestGateway,
            sessionId
          })
        )
      } catch (err) {
        // Leave the chip in place so submit-time sync can retry (or the user can
        // remove it) and flag the card; also toast so a hard failure (unreadable
        // file, gateway perms) isn't swallowed while the user keeps typing.
        setComposerAttachmentUploadState(attachment.id, 'error')
        notifyError(err, copy.dropFiles)
      }
    },
    [copy.dropFiles, requestGateway]
  )

  const composerAttachments = useStore($composerAttachments)

  useEffect(() => {
    if (!activeSessionId) {
      return
    }

    for (const attachment of composerAttachments) {
      const needsUpload =
        attachment.kind === 'file' &&
        Boolean(attachment.path) &&
        !attachment.attachedSessionId &&
        !attachment.uploadState &&
        !eagerUploadInFlight.current.has(attachment.id)

      if (!needsUpload) {
        continue
      }

      const task = eagerlyUploadAttachment(activeSessionId, attachment).finally(() =>
        eagerUploadInFlight.current.delete(attachment.id)
      )

      eagerUploadInFlight.current.set(attachment.id, task)
    }
  }, [activeSessionId, composerAttachments, eagerlyUploadAttachment])

  // Per-session turn-lifecycle generation counter. Bumped whenever a cancel or
  // new turn (submit / reload / edit / restore) starts so an older in-flight
  // cancelRun's async `releaseBusy()` can never clobber Turn 2's busy=true.
  const turnGenerationSeqRef = useRef(0)
  const turnGenerationBySessionRef = useRef<Map<string, number>>(new Map())

  const bumpTurnGeneration = useCallback((sessionId: string): number => {
    const next = ++turnGenerationSeqRef.current
    turnGenerationBySessionRef.current.set(sessionId, next)

    return next
  }, [])

  const submitPromptText = useSubmitPrompt({
    activeSessionIdRef,
    busyRef,
    copy,
    createBackendSessionForSend,
    discardQueuedDeltas,
    evictSessionRuntime,
    getRoutedStoredSessionId,
    getRuntimeIdForStoredSession,
    getRouteToken,
    onTurnStart: bumpTurnGeneration,
    requestGateway,
    resumeStoredSession,
    selectedStoredSessionIdRef,
    syncAttachmentsForSubmit,
    updateSessionState
  })

  // Queue a handoff of this session to a messaging platform and watch it to
  // a terminal state. We only write the request through the gateway; the
  // separate `hermes gateway` process performs the actual transfer, so we
  // poll `handoff.state` (mirror of the CLI's block-poll) for the result.
  const handoffSession = useCallback(
    async (
      platform: string,
      options?: { onProgress?: (state: string) => void; sessionId?: string }
    ): Promise<HandoffResult> => {
      const sid = options?.sessionId || activeSessionIdRef.current

      if (!sid) {
        return { error: copy.sessionUnavailable, ok: false }
      }

      const target = normalize(platform)

      if (!target) {
        return { error: copy.handoff.failed(''), ok: false }
      }

      try {
        options?.onProgress?.('pending')
        await requestGateway<HandoffRequestResponse>('handoff.request', {
          platform: target,
          session_id: sid
        })
      } catch (err) {
        return { error: inlineErrorMessage(err, copy.handoff.failed(target)), ok: false }
      }

      const markCompleted = (): HandoffResult => {
        appendSessionTextMessage(sid, 'system', copy.handoff.systemNote(target))
        notify({ kind: 'success', message: copy.handoff.success(target) })

        return { ok: true }
      }

      const deadline = Date.now() + 60_000
      let lastState = 'pending'

      while (Date.now() < deadline) {
        await delay(800)

        let record: HandoffStateResponse

        try {
          record = await requestGateway<HandoffStateResponse>('handoff.state', { session_id: sid })
        } catch {
          continue
        }

        const state = record.state || 'pending'

        if (state !== lastState) {
          options?.onProgress?.(state)
          lastState = state
        }

        if (state === 'completed') {
          return markCompleted()
        }

        if (state === 'failed') {
          return { error: record.error || copy.handoff.failed(target), ok: false }
        }
      }

      const cleanup = await requestGateway<HandoffFailResponse>('handoff.fail', {
        error: copy.handoff.timedOut,
        session_id: sid
      }).catch(() => null)

      if (cleanup?.state === 'completed') {
        return markCompleted()
      }

      return { error: copy.handoff.timedOut, ok: false }
    },
    [activeSessionIdRef, appendSessionTextMessage, copy, requestGateway]
  )

  const executeSlashCommand = useSlashCommand({
    activeSessionIdRef,
    appendSessionTextMessage,
    branchCurrentSession,
    busyRef,
    copy,
    createBackendSessionForSend,
    getRoutedStoredSessionId,
    getRuntimeIdForStoredSession,
    handleSkinCommand,
    handoffSession,
    openMemoryGraph,
    openNewSessionTile,
    refreshSessions,
    requestGateway,
    resumeStoredSession,
    selectedStoredSessionIdRef,
    startFreshSessionDraft,
    submitPromptText,
    updateSessionState
  })

  const submitText = useCallback(
    async (rawText: string, options?: SubmitTextOptions) => {
      const visibleText = sanitizeComposerInput(rawText).trim()
      const attachments = options?.attachments ?? $composerAttachments.get()

      if (!attachments.length && SLASH_COMMAND_RE.test(visibleText)) {
        triggerHaptic('selection')
        // Forward the explicit target (background queue drain, tile) — dropping
        // it ran the command against whatever chat happened to be in front.
        await executeSlashCommand(visibleText, options?.sessionId ? { sessionId: options.sessionId } : undefined)

        return true
      }

      return await submitPromptText(rawText, options)
    },
    [executeSlashCommand, submitPromptText]
  )

  const transcribeVoiceAudio = useCallback(
    async (audio: Blob) => {
      if (!sttEnabled) {
        throw new Error(copy.sttDisabled)
      }

      const dataUrl = await blobToDataUrl(audio)
      const result = await transcribeAudio(dataUrl, audio.type)

      return result.transcript
    },
    [copy.sttDisabled, sttEnabled]
  )

  const cancelRun = useCallback(async () => {
    // Read from the ref, not the closure-captured `activeSessionId`. The
    // actions bag is a stable ref mutated in place (Object.assign on each
    // ContribWiring render), and ChatRoutesSurface is memoized on that stable
    // ref — so it does NOT re-render when activeSessionId changes, which means
    // the ChatView element's onCancel prop holds a stale cancelRun closure.
    // The closure's `activeSessionId` can be a previous session's id (or null
    // from a new-chat draft), sending session.interrupt to the wrong session.
    // The ref is updated via useEffect on every activeSessionId change, so it
    // always reflects the current session — same pattern submitText uses.
    const sessionId = activeSessionIdRef.current
    const targetStoredId = selectedStoredSessionIdRef.current
    let expectedForegroundSessionId = sessionId
    let cancelGeneration = sessionId ? bumpTurnGeneration(sessionId) : null

    const isSuperseded = () => {
      if (expectedForegroundSessionId && activeSessionIdRef.current !== expectedForegroundSessionId) {
        return true
      }

      if (
        expectedForegroundSessionId &&
        cancelGeneration !== null &&
        turnGenerationBySessionRef.current.get(expectedForegroundSessionId) !== cancelGeneration
      ) {
        return true
      }

      if (expectedForegroundSessionId && $sessionStates.get()[expectedForegroundSessionId]?.busy) {
        return true
      }

      return false
    }

    const releaseBusy = () => {
      if (!isSuperseded()) {
        setMutableRef(busyRef, false)
        setBusy(false)
      }
    }

    setAwaitingResponse(false)
    setTurnStartedAt(null)

    if (!sessionId) {
      releaseBusy()
      setMessages(withInterruptedNoticeIfTrailingUser(finalizeInterruptedMessages($messages.get())))

      return
    }

    // Drop any buffered streaming deltas before finalizing so the pending
    // flush timer cannot leak cancelled-turn tokens into a subsequent turn.
    discardQueuedDeltas?.(sessionId)

    updateSessionState(sessionId, state => {
      const streamId = state.streamId
      const messages = withInterruptedNoticeIfTrailingUser(finalizeInterruptedMessages(state.messages, streamId))

      return {
        ...state,
        messages,
        busy: false,
        awaitingResponse: false,
        streamId: null,
        pendingBranchGroup: null,
        needsInput: false,
        interrupted: true,
        turnConfirmedByServer: false,
        turnStartedAt: null
      }
    })

    // Stop / send-queued-now cancels only the active turn (matching the
    // backend `session.interrupt` contract). Detached background processes
    // (`terminal(background=true)`) and background subagents intentionally keep
    // running — users stop them individually with the row's "x" button, while
    // destructive timeline rewinds (restore/edit) and session eviction call
    // `resetSessionBackground`.
    clearSessionTodos(sessionId)
    pruneFinishedSessionSubagents(sessionId)
    pruneDelegateFallbackSubagents(sessionId)
    setSessionDraftingTool(sessionId, '')
    setSessionWaitStatus(sessionId, null)
    // Stop ends the turn, so the gateway is no longer blocked on any prompt it
    // raised. Drop this session's pending clarify / approval / sudo / secret so
    // a dead panel (and the sidebar "needs input" dot) can't linger and accept
    // an answer the backend will reject.
    clearAllPrompts(sessionId)
    clearClarifyRequest(undefined, sessionId)

    try {
      await requestGateway('session.interrupt', { session_id: sessionId })
      releaseBusy()
    } catch (err) {
      let stopError = err

      if (
        isSessionNotFoundError(err) &&
        targetStoredId &&
        selectedStoredSessionIdRef.current === targetStoredId &&
        !isSuperseded()
      ) {
        try {
          const resumeProfile = await resolveSessionProfile(targetStoredId)

          if (selectedStoredSessionIdRef.current !== targetStoredId || isSuperseded()) {
            releaseBusy()

            return
          }

          const resumed = await requestGateway<{ session_id: string }>('session.resume', {
            session_id: targetStoredId,
            source: 'desktop',
            omit_messages: true,
            ...(resumeProfile ? { profile: resumeProfile } : {})
          })

          const recoveredId = resumed?.session_id

          if (recoveredId && selectedStoredSessionIdRef.current === targetStoredId && !isSuperseded()) {
            expectedForegroundSessionId = recoveredId
            cancelGeneration = bumpTurnGeneration(recoveredId)
            activeSessionIdRef.current = recoveredId
            setActiveSessionId(recoveredId)
            await requestGateway('session.interrupt', { session_id: recoveredId })
            releaseBusy()

            return
          }
        } catch (resumeErr) {
          stopError = resumeErr
        }
      }

      releaseBusy()
      notifyError(stopError, copy.stopFailed)
    }
  }, [
    activeSessionIdRef,
    bumpTurnGeneration,
    busyRef,
    copy.stopFailed,
    discardQueuedDeltas,
    requestGateway,
    selectedStoredSessionIdRef,
    updateSessionState
  ])

  // The desktop steering action is an immediate correction: the core cancels
  // model generation and rebuilds the live turn with displayed reasoning and
  // completed work intact. During a tool it waits for the safe result boundary.
  // Returns false when the turn raced to completion so the composer can queue.
  const redirectPrompt = useCallback(
    async (rawText: string): Promise<boolean> => {
      const text = sanitizeComposerInput(rawText).trim()
      // Ref, not the closure-captured prop — see cancelRun above. A redirect
      // reaches the live model mid-turn, so a stale target delivers the user's
      // correction into a conversation they are no longer looking at.
      const sessionId = activeSessionIdRef.current
      const targetStoredId = selectedStoredSessionIdRef.current

      if (!text || !sessionId) {
        return false
      }

      // Accepted whether the live turn was redirected in place or queued for
      // the next turn (the build window, before the agent is wired) — either
      // way the correction reaches the model, so record it once as a real user
      // message after the interrupted checkpoint, matching the durable core
      // transcript rather than a system note that changes role after reload.
      const send = async (id: string): Promise<boolean> => {
        // Redirect aborts the model request, so the completion event can race
        // its RPC response. Insert before the live reply *before* awaiting the
        // gateway; appending after the response leaves the correction below a
        // reply that the redirect has already replaced.
        const messageId = appendSessionTextMessage(id, 'user', text, targetStoredId, {
          insertBeforeActiveReply: true
        })

        const discardOptimisticMessage = () =>
          updateSessionState(id, state => ({
            ...state,
            messages: state.messages.filter(message => message.id !== messageId)
          }))

        const moveOptimisticMessageToEnd = () =>
          updateSessionState(id, state => {
            const message = state.messages.find(candidate => candidate.id === messageId)

            if (!message) {
              return state
            }

            // Tag queued redirect bubbles as non-rewindable while queued so an
            // earlier turn's `message.complete { user_row_id }` never mis-stamps
            // onto them (and they stay un-rewindable until their own turn starts).
            const queuedMessage: ChatMessage = {
              ...message,
              id: message.id.startsWith('user-redirect-queued-')
                ? message.id
                : message.id.replace(/^user-/, 'user-redirect-queued-'),
              rewindable: false
            }

            return {
              ...state,
              messages: [...state.messages.filter(candidate => candidate.id !== messageId), queuedMessage]
            }
          })

        try {
          const result = await requestGateway<SessionRedirectResponse>('session.redirect', { session_id: id, text })

          if (result?.status === 'redirected') {
            triggerHaptic('submit')

            return true
          }

          if (result?.status === 'queued') {
            // Build-window redirects become the next turn, not part of the
            // active reply, so retain the optimistic row at the tail.
            moveOptimisticMessageToEnd()
            triggerHaptic('submit')

            return true
          }
        } catch (err) {
          discardOptimisticMessage()
          throw err
        }

        discardOptimisticMessage()

        return false
      }

      try {
        return await send(sessionId)
      } catch (err) {
        // A stale runtime id after reconnect 404s ("session not found"): resume
        // the stored session and retry once, mirroring stopPrompt so a
        // correction right after a reconnect isn't lost to the race.
        if (isSessionNotFoundError(err) && targetStoredId && selectedStoredSessionIdRef.current === targetStoredId) {
          try {
            const resumeProfile = await resolveSessionProfile(targetStoredId)

            if (selectedStoredSessionIdRef.current !== targetStoredId) {
              return false
            }

            const resumed = await requestGateway<{ session_id: string }>('session.resume', {
              session_id: targetStoredId,
              source: 'desktop',
              omit_messages: true,
              ...(resumeProfile ? { profile: resumeProfile } : {})
            })

            const recoveredId = resumed?.session_id

            if (recoveredId && selectedStoredSessionIdRef.current === targetStoredId) {
              activeSessionIdRef.current = recoveredId
              setActiveSessionId(recoveredId)

              return await send(recoveredId)
            }
          } catch {
            // fall through — caller queues so nothing is lost
          }
        }
        // Swallow — caller queues the text so nothing is lost.
      }

      return false
    },
    [activeSessionIdRef, appendSessionTextMessage, requestGateway, selectedStoredSessionIdRef, updateSessionState]
  )

  const readSessionMessages = useCallback(
    (sessionId: string): ChatMessage[] => $sessionStates.get()[sessionId]?.messages ?? $messages.get(),
    []
  )

  const recoverStaleRuntimeForRewind = useCallback(
    async (
      previousSessionId: string,
      targetStoredId: string | null,
      optimisticState: ClientSessionState | undefined
    ): Promise<string | null> => {
      if (!targetStoredId || selectedStoredSessionIdRef.current !== targetStoredId) {
        return null
      }

      const resumeProfile = await resolveSessionProfile(targetStoredId)

      if (selectedStoredSessionIdRef.current !== targetStoredId) {
        return null
      }

      const resumed = await requestGateway<{ session_id: string }>('session.resume', {
        session_id: targetStoredId,
        source: 'desktop',
        omit_messages: true,
        ...(resumeProfile ? { profile: resumeProfile } : {})
      })

      const recoveredId = resumed?.session_id

      if (!recoveredId || selectedStoredSessionIdRef.current !== targetStoredId) {
        return null
      }

      activeSessionIdRef.current = recoveredId
      setActiveSessionId(recoveredId)

      if (recoveredId !== previousSessionId) {
        const snapshot = optimisticState ?? $sessionStates.get()[previousSessionId]

        if (snapshot) {
          discardQueuedDeltas?.(recoveredId)
          bumpTurnGeneration(recoveredId)
          updateSessionState(
            recoveredId,
            state => ({
              ...snapshot,
              storedSessionId: targetStoredId ?? snapshot.storedSessionId ?? state.storedSessionId
            }),
            targetStoredId
          )
        }

        evictSessionRuntime?.(previousSessionId)
      }

      return recoveredId
    },
    [
      activeSessionIdRef,
      bumpTurnGeneration,
      discardQueuedDeltas,
      evictSessionRuntime,
      requestGateway,
      selectedStoredSessionIdRef,
      updateSessionState
    ]
  )

  const reloadFromMessage = useCallback(
    async (parentId: string | null) => {
      // Ref, not the closure-captured prop — a truncating resubmit aimed at a
      // stale session deletes the wrong transcript.
      const sessionId = activeSessionIdRef.current
      const targetStoredId = selectedStoredSessionIdRef.current
      const lockKey = canonicalSubmitLockKey(targetStoredId, sessionId)

      if (!sessionId || $busy.get() || _submitInFlight.has(lockKey)) {
        return
      }

      const previousMessages = readSessionMessages(sessionId)
      const plan = planReload(previousMessages, parentId)

      if (!plan) {
        return
      }

      _submitInFlight.add(lockKey)

      let effectiveSessionId = sessionId
      let previousState: ClientSessionState | undefined
      let optimisticState: ClientSessionState | undefined

      discardQueuedDeltas?.(sessionId)
      bumpTurnGeneration(sessionId)
      clearNotifications()
      updateSessionState(sessionId, state => {
        previousState = state
        const next = applyReloadOptimistic(state, plan)
        optimisticState = next

        return next
      })

      const sendReload = (sid: string) =>
        requestGateway(
          'prompt.submit',
          {
            session_id: sid,
            text: plan.text,
            ...truncateSubmitParams(plan.truncateOrdinal, {
              expectedText: plan.expectedText,
              rowId: plan.rowId
            })
          },
          PROMPT_SUBMIT_REQUEST_TIMEOUT_MS
        )

      try {
        await sendReload(effectiveSessionId)
      } catch (err) {
        let surfaced = err

        if (isSessionNotFoundError(surfaced)) {
          try {
            const recoveredId = await recoverStaleRuntimeForRewind(effectiveSessionId, targetStoredId, optimisticState)

            if (recoveredId) {
              effectiveSessionId = recoveredId
              await sendReload(recoveredId)

              return
            }
          } catch (retryErr) {
            surfaced = retryErr
          }
        }

        updateSessionState(effectiveSessionId, state => ({
          ...state,
          busy: false,
          awaitingResponse: false,
          interrupted: previousState?.interrupted ?? state.interrupted,
          messages: previousState?.messages ?? previousMessages,
          pendingBranchGroup: previousState?.pendingBranchGroup ?? null,
          sawAssistantPayload: previousState?.sawAssistantPayload ?? false
        }))
        notifyError(surfaced, copy.regenerateFailed)
      } finally {
        _submitInFlight.delete(lockKey)
      }
    },
    [
      activeSessionIdRef,
      bumpTurnGeneration,
      copy.regenerateFailed,
      discardQueuedDeltas,
      readSessionMessages,
      recoverStaleRuntimeForRewind,
      requestGateway,
      selectedStoredSessionIdRef,
      updateSessionState
    ]
  )

  // Cursor-style "restore checkpoint": rewind the conversation to a past user
  // prompt and run it again from there. Reuses the edit composer's rewind
  // mechanism — `prompt.submit` with `truncate_before_user_ordinal` drops that
  // user turn and everything after it from the session history, then the same
  // text is submitted as a fresh turn. Callers confirm before invoking; errors
  // are rethrown so callers can surface failures. Idle rewinds submit directly:
  // interrupting an idle agent can leave a stale interrupt flag that cancels the
  // fresh turn. Live/stuck turns interrupt first, and a raced "session busy"
  // response interrupts + retries through the shared busy gate.
  const submitRewindPrompt = useCallback(
    (
      sessionId: string,
      text: string,
      truncateOrdinal: number | undefined,
      interruptFirst: boolean,
      truncateOptions?: TruncateTargetOptions
    ) => runRewindSubmit(requestGateway, sessionId, text, truncateOrdinal, interruptFirst, truncateOptions),
    [requestGateway]
  )

  const restoreToMessage = useCallback(
    async (messageId: string, target?: RestoreMessageTarget) => {
      // Ref, not the closure-captured prop — a rewind is destructive, so a
      // stale target truncates a conversation the user did not ask to rewind.
      const sessionId = activeSessionIdRef.current

      if (!sessionId) {
        throw new Error(translateNow('chatExtras.noActiveSessionRestore'))
      }

      const targetStoredId = selectedStoredSessionIdRef.current
      const lockKey = canonicalSubmitLockKey(targetStoredId, sessionId)

      if (_submitInFlight.has(lockKey)) {
        return
      }

      const messages = readSessionMessages(sessionId)
      const plan = planRestore(messages, messageId, target)

      _submitInFlight.add(lockKey)

      // The turns we're discarding may have spawned todos, background processes,
      // blocking prompts, or an in-flight journal tail; wipe them all before the
      // fresh run repopulates so nothing from the abandoned timeline leaks back.
      clearSessionTodos(sessionId)
      resetSessionBackground(sessionId)
      clearPreviewArtifacts(sessionId)
      setSessionDraftingTool(sessionId, '')
      setSessionWaitStatus(sessionId, null)
      clearAllPrompts(sessionId)
      clearClarifyRequest(undefined, sessionId)
      clearInFlightTurnJournal(targetStoredId)
      discardQueuedDeltas?.(sessionId)
      bumpTurnGeneration(sessionId)

      clearNotifications()
      const wasBusy = busyRef.current || $busy.get()
      setMutableRef(busyRef, true)
      setBusy(true)
      setAwaitingResponse(true)
      let effectiveSessionId = sessionId
      let optimisticState: ClientSessionState | undefined

      updateSessionState(sessionId, state => {
        const next = applyRewindOptimistic(state, plan.sourceIndex, undefined, wasBusy)
        optimisticState = next

        return next
      })

      const canFallbackPlainResend = canFallbackToPlainResend(messages, plan)

      const clearInterruptedLatch = (sid: string) => {
        if (wasBusy) {
          updateSessionState(sid, state => (state.interrupted ? { ...state, interrupted: false } : state))
        }
      }

      try {
        await submitRewindPrompt(effectiveSessionId, plan.text, plan.truncateOrdinal, wasBusy, {
          expectedText: plan.expectedText,
          rowId: plan.rowId
        })

        clearInterruptedLatch(effectiveSessionId)
      } catch (err) {
        let surfaced = err

        if (isSessionNotFoundError(surfaced)) {
          try {
            const recoveredId = await recoverStaleRuntimeForRewind(effectiveSessionId, targetStoredId, optimisticState)

            if (recoveredId) {
              effectiveSessionId = recoveredId

              await submitRewindPrompt(recoveredId, plan.text, plan.truncateOrdinal, false, {
                expectedText: plan.expectedText,
                rowId: plan.rowId
              })

              clearInterruptedLatch(recoveredId)

              return
            }
          } catch (retryErr) {
            surfaced = retryErr
          }
        }

        if (canFallbackPlainResend && isStaleTargetError(surfaced)) {
          try {
            await submitRewindPrompt(effectiveSessionId, plan.text, undefined, false)
            clearInterruptedLatch(effectiveSessionId)

            return
          } catch (retryErr) {
            surfaced = retryErr
          }
        }

        // The rewind never landed (e.g. the gateway stayed busy past the retry
        // deadline or target mismatch). Roll the optimistic truncation back to
        // the full original history so the UI doesn't desync from what's persisted.
        if (activeSessionIdRef.current === effectiveSessionId) {
          setMutableRef(busyRef, false)
          setBusy(false)
          setAwaitingResponse(false)
        }

        updateSessionState(effectiveSessionId, state => ({
          ...state,
          busy: false,
          awaitingResponse: false,
          interrupted: false,
          messages
        }))
        throw surfaced
      } finally {
        _submitInFlight.delete(lockKey)
      }
    },
    [
      activeSessionIdRef,
      bumpTurnGeneration,
      busyRef,
      discardQueuedDeltas,
      readSessionMessages,
      recoverStaleRuntimeForRewind,
      selectedStoredSessionIdRef,
      submitRewindPrompt,
      updateSessionState
    ]
  )

  const editMessage = useCallback(
    async (edited: AppendMessage) => {
      // Ref, not the closure-captured prop — an edit rewinds and resubmits, so
      // a stale target rewrites the wrong session's history.
      const sessionId = activeSessionIdRef.current
      const targetStoredId = selectedStoredSessionIdRef.current
      const lockKey = canonicalSubmitLockKey(targetStoredId, sessionId)
      const messages = sessionId ? readSessionMessages(sessionId) : []
      const plan = sessionId ? planEdit(messages, edited) : null

      if (!sessionId || !plan || _submitInFlight.has(lockKey)) {
        return
      }

      _submitInFlight.add(lockKey)

      // Sending an edit is a revert: rewind to this prompt and re-run with the
      // new text (submitRewindPrompt interrupts a live turn first). Same as
      // restore, so drop the abandoned timeline's todos/background/prompts.
      clearSessionTodos(sessionId)
      resetSessionBackground(sessionId)
      clearPreviewArtifacts(sessionId)
      setSessionDraftingTool(sessionId, '')
      setSessionWaitStatus(sessionId, null)
      clearAllPrompts(sessionId)
      clearClarifyRequest(undefined, sessionId)
      clearInFlightTurnJournal(targetStoredId)
      discardQueuedDeltas?.(sessionId)
      bumpTurnGeneration(sessionId)

      clearNotifications()
      const wasBusy = busyRef.current || $busy.get()
      setMutableRef(busyRef, true)
      setBusy(true)
      setAwaitingResponse(true)
      let effectiveSessionId = sessionId
      let optimisticState: ClientSessionState | undefined

      updateSessionState(sessionId, state => {
        const next = applyRewindOptimistic(state, plan.sourceIndex, plan.editedMessage, wasBusy)
        optimisticState = next

        return next
      })

      const canFallbackPlainResend = canFallbackToPlainResend(messages, plan)

      const clearInterruptedLatch = (sid: string) => {
        if (wasBusy) {
          updateSessionState(sid, state => (state.interrupted ? { ...state, interrupted: false } : state))
        }
      }

      try {
        await submitRewindPrompt(effectiveSessionId, plan.text, plan.truncateOrdinal, wasBusy, {
          expectedText: plan.expectedText,
          rowId: plan.rowId
        })

        clearInterruptedLatch(effectiveSessionId)
      } catch (err) {
        let surfaced = err

        if (isSessionNotFoundError(surfaced)) {
          try {
            const recoveredId = await recoverStaleRuntimeForRewind(effectiveSessionId, targetStoredId, optimisticState)

            if (recoveredId) {
              effectiveSessionId = recoveredId

              await submitRewindPrompt(recoveredId, plan.text, plan.truncateOrdinal, false, {
                expectedText: plan.expectedText,
                rowId: plan.rowId
              })

              clearInterruptedLatch(recoveredId)

              return
            }
          } catch (retryErr) {
            surfaced = retryErr
          }
        }

        if (canFallbackPlainResend && isStaleTargetError(surfaced)) {
          try {
            // Already interrupted on the first attempt — submit as a plain resend.
            await submitRewindPrompt(effectiveSessionId, plan.text, undefined, false)
            clearInterruptedLatch(effectiveSessionId)

            return
          } catch (retryErr) {
            surfaced = retryErr
          }
        }

        // Roll the optimistic edit/truncation back to the original history so the
        // UI stays in sync with what's persisted instead of stranding a partial
        // timeline.
        if (activeSessionIdRef.current === effectiveSessionId) {
          setMutableRef(busyRef, false)
          setBusy(false)
          setAwaitingResponse(false)
        }

        updateSessionState(effectiveSessionId, state => ({
          ...state,
          busy: false,
          awaitingResponse: false,
          interrupted: false,
          messages
        }))
        notifyError(surfaced, copy.editFailed)
      } finally {
        _submitInFlight.delete(lockKey)
      }
    },
    [
      activeSessionIdRef,
      bumpTurnGeneration,
      busyRef,
      copy.editFailed,
      discardQueuedDeltas,
      readSessionMessages,
      recoverStaleRuntimeForRewind,
      selectedStoredSessionIdRef,
      submitRewindPrompt,
      updateSessionState
    ]
  )

  const handleThreadMessagesChange = useCallback(
    (nextMessages: readonly ThreadMessage[]) => {
      const sessionId = activeSessionIdRef.current

      if (!sessionId) {
        return
      }

      updateSessionState(sessionId, state => applyBranchVisibility(state, nextMessages))
    },
    [activeSessionIdRef, updateSessionState]
  )

  return {
    cancelRun,
    editMessage,
    // Session tiles route their slash input here (targets THEIR session via
    // options.sessionId; app-level effects — branch, handoff — act on main).
    executeSlashCommand,
    handleThreadMessagesChange,
    handoffSession,
    reloadFromMessage,
    restoreToMessage,
    redirectPrompt,
    /** @deprecated Use `redirectPrompt` — this is an active-turn redirect, not tool steer. */
    steerPrompt: redirectPrompt,
    submitText,
    transcribeVoiceAudio
  }
}
