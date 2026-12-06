import type { ThreadMessageLike } from '@assistant-ui/react'
import { type BillingBlock, skillInvocationText } from '@hermes/shared'

import { translateNow } from '@/i18n/runtime'
import { extractImageRefs } from '@/lib/embedded-images'
import { dedupeGeneratedImageEchoesInParts } from '@/lib/generated-images'
import { mediaDisplayLabel, mediaMarkdownHref } from '@/lib/media'
import { normalize } from '@/lib/text'
import { parseTodos } from '@/lib/todos'
import type { MessageReaction, SessionMessage, UsageStats } from '@/types/hermes'

export type ChatMessagePart = Exclude<ThreadMessageLike['content'], string>[number]

export type ChatMessage = {
  id: string
  role: SessionMessage['role']
  parts: ChatMessagePart[]
  timestamp?: number
  pending?: boolean
  error?: string
  branchGroupId?: string
  hidden?: boolean
  /** Sealed mid-turn commentary (`message.interim`) — rendered without the
   *  action footer so only the turn's final reply carries copy/refresh, and
   *  the live view matches rehydration (which merges the turn into one bubble). */
  interim?: boolean
  /** Composer attachment ref strings (`@file:...`, `@image:...`) sent with this user message. */
  attachmentRefs?: string[]
  /** Backend-resolvable attachment refs (e.g. `@image:<path>`) for replay when `attachmentRefs` holds inline `data:` preview URLs. */
  replayRefs?: string[]
  /** Exact backend-submitted text for live optimistic user turns (e.g. default image prompt or context refs + prose). */
  submittedText?: string
  /** Pre-hoist prompt text for persisted `--- Attached Context ---` turns so rewind expected-text verification matches stored DB content. */
  rewindExpectedText?: string
  /** Durable backend `messages.id`. Absent until the row is persisted. */
  rowId?: number
  /** Owning stored session id when known from backend persistence. */
  sessionId?: string
  /** True when the persisted row was archived by context compaction. */
  compacted?: boolean
  /** False when this row cannot be rewound (ancestor session, compacted row, queued/inflight projection). */
  rewindable?: boolean
  /** Emoji reactions on this message — one per author (see MessageReaction). */
  reactions?: MessageReaction[]
}

export type GatewayEventPayload = {
  text?: string
  user?: string
  display_kind?: string
  reasoning?: string
  rendered?: string
  status?: string
  message?: string
  id?: string
  name?: string
  tool_id?: string
  tool_call_id?: string
  args?: unknown
  arguments?: unknown
  context?: string
  input?: unknown
  preview?: string
  result?: unknown
  summary?: string
  error?: string | boolean
  inline_diff?: string
  duration_s?: number
  todos?: unknown
  model?: string
  provider?: string
  reasoning_effort?: string
  service_tier?: string
  fast?: boolean
  approval_mode?: string
  yolo?: boolean
  running?: boolean
  cwd?: string
  branch?: string
  credential_warning?: string
  install_warning?: string
  personality?: string
  usage?: Partial<UsageStats>
  // agent.terminal.output — live chunk for a read-only agent terminal tab
  process_id?: string
  chunk?: string
  // clarify.request
  request_id?: string
  question?: string
  choices?: string[] | null
  // approval.request (dangerous command / execute_code) — session-keyed
  command?: string
  description?: string
  // False when a tirith content-security warning forbids a permanent allow.
  allow_permanent?: boolean
  smart_denied?: boolean
  // secret.request (skill credential capture)
  env_var?: string
  prompt?: string
  // terminal.read.request / preview.read.request (GUI agent reading the
  // in-app terminal pane or the browser/preview pane)
  start?: number
  count?: number
  // status.update (kind=process → background process completion/watch-match)
  kind?: string
  // pane.reveal (agent focusing a desktop pane via the focus_pane tool)
  pane?: string
  // message.reaction (agent reacting via the react_to_message tool) — the
  // durable messages.id, that row's full reaction list after the write, and
  // the row's role so a live (not-yet-round-tripped) message can be matched.
  row_id?: number
  reactions?: MessageReaction[]
  role?: string
  // session.title (live auto-title push) — stored session id + generated title
  session_id?: string
  title?: string
  // session.info — the stored (durable) session id for this runtime session.
  // Lets the desktop app map runtime→stored for background sessions it hasn't
  // opened, so the sidebar working indicator updates without opening the chat.
  stored_session_id?: string
  // moa.reference / moa.aggregating (Mixture of Agents per-model relay)
  label?: string
  index?: number
  aggregator?: string
  // moa.progress / moa.phase (Mixture of Agents fan-out progress relay)
  refs_done?: number
  refs_total?: number
  phase?: string
  // message.complete — signals the final text was already previewed via
  // interim_assistant_callback, so the UI can settle instead of duplicating.
  response_previewed?: boolean
  // message.complete with status "error" — `text` is streamed partial output
  // (keep it visible), not the error string.
  partial?: boolean
  // message.complete with status "error" — the failed turn was retained
  // backend-side and will replay through session.resume's inflight payload.
  recoverable?: boolean
  // message.complete with status "error" — durable `messages.id` of the
  // persisted `turn_error` row so dismissError can soft-delete the exact row.
  error_row_id?: number
  // message.start / message.complete — durable `messages.id` of the persisted
  // user turn row so live turns acquire row_id anchoring without rehydration.
  user_row_id?: number
  // Structured billing wall forwarded on message.complete when a turn fails
  // with FailoverReason.billing (shape mirrors @hermes/shared BillingBlock).
  billing?: BillingBlock
  failure_reason?: string
}

export function textPart(text: string): ChatMessagePart {
  return { type: 'text', text }
}

export function reasoningPart(text: string): ChatMessagePart {
  return { type: 'reasoning', text }
}

const MEDIA_LINE_RE = /(^|\n)[\t ]*[`"']?MEDIA:\s*(?<line>`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|\S+)[`"']?[\t ]*(\n|$)/g

const MEDIA_TAG_RE = /[`"']?MEDIA:\s*(?<inline>`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|\S+)[`"']?/g

function unquoteMediaPath(value: string): string {
  const trimmed = value.trim()
  const quote = trimmed[0]

  return quote && quote === trimmed.at(-1) && ['"', "'", '`'].includes(quote) ? trimmed.slice(1, -1) : trimmed
}

function mediaLink(value: string): string {
  const path = unquoteMediaPath(value)

  return `[${mediaDisplayLabel(path)}](${mediaMarkdownHref(path)})`
}

export function renderMediaTags(text: string): string {
  return text
    .replace(
      MEDIA_LINE_RE,
      (_match, lead: string, value: string, trailer: string) => `${lead}${mediaLink(value)}${trailer}`
    )
    .replace(MEDIA_TAG_RE, (_match, value: string) => mediaLink(value))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
}

export function assistantTextPart(text: string): ChatMessagePart {
  return textPart(renderMediaTags(text))
}

export function chatMessageText(message: ChatMessage): string {
  return message.parts
    .filter((part): part is Extract<ChatMessagePart, { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('')
}

export interface UnspokenTurnSpeech {
  /** First unspoken assistant bubble — stable for the turn, the live speech session binds to it. */
  id: string
  /** Whether the newest assistant bubble is still streaming. */
  pending: boolean
  /** All unspoken assistant text in message order, bubbles joined on a blank line. */
  text: string
}

/**
 * Collect every unspoken assistant bubble after `lastSpokenId`, in order.
 *
 * A turn with tool calls produces several assistant bubbles — narration
 * ("Let me check…") sealed as interims, then the final answer as a fresh
 * bubble. Voice conversation speaks a turn through ONE live session bound to
 * one response id, so it needs all of that text as a single growing string;
 * selecting only one bubble silently drops everything after it. The blank-line
 * join is a sentence boundary for the server's cutter, so a sealed bubble's
 * tail is flushed as soon as the next bubble starts.
 */
export function collectUnspokenTurnSpeech(
  messages: ChatMessage[],
  lastSpokenId: string | null
): UnspokenTurnSpeech | null {
  const spokenIndex = lastSpokenId ? messages.findLastIndex(m => m.id === lastSpokenId) : -1

  let id: string | null = null
  let pending = false
  const parts: string[] = []

  for (const message of messages.slice(spokenIndex + 1)) {
    if (message.role !== 'assistant' || message.hidden) {
      continue
    }

    pending = Boolean(message.pending)
    const text = chatMessageText(message).trim()

    if (!text) {
      continue
    }

    id ??= message.id
    parts.push(text)
  }

  if (!id) {
    return null
  }

  return { id, pending, text: parts.join('\n\n') }
}

/**
 * Merge the final assistant text into a message's parts.
 *
 * - Replaces streamed `text` parts with the authoritative final response.
 * - Keeps independent reasoning even when the final text shares its prefix.
 * - Keeps all other part types (tool-call, image, etc.).
 */
export function mergeFinalAssistantText(parts: ChatMessagePart[], finalText: string): ChatMessagePart[] {
  const kept = parts.filter(part => part.type !== 'text')

  return finalText ? [...kept, assistantTextPart(finalText)] : kept
}

const ATTACHED_CONTEXT_MARKER_RE = /(?:^|\n)--- Attached Context ---\s*\n/
const CONTEXT_WARNINGS_MARKER_RE = /(?:^|\n)--- Context Warnings ---[\s\S]*$/
const CONTEXT_REF_RE = /@(file|folder|url|image|tool|terminal):(?:"[^"\n]+"|'[^'\n]+'|`[^`\n]+`|\S+)/g

function textFromUnknown(value: unknown, depth = 0): string {
  if (typeof value === 'string') {
    return value
  }

  if (value === null || value === undefined) {
    return ''
  }

  if (depth > 2) {
    return ''
  }

  if (Array.isArray(value)) {
    return value.map(item => textFromUnknown(item, depth + 1)).join('')
  }

  if (typeof value === 'object') {
    const row = value as Record<string, unknown>
    const textValue = row.text ?? row.output_text ?? row.content ?? row.message
    const nestedText = textFromUnknown(textValue, depth + 1)

    if (nestedText) {
      return nestedText
    }

    try {
      return JSON.stringify(value)
    } catch {
      return ''
    }
  }

  return String(value)
}

interface DisplayContentResult {
  displayText: string
  rewindExpectedText?: string
}

function displayContentForMessage(role: SessionMessage['role'], content: unknown): DisplayContentResult {
  const textContent = textFromUnknown(content)

  if (role !== 'user') {
    return { displayText: textContent }
  }

  // A `/skill` turn is stored expanded (the whole skill body). Current
  // gateways project it to the invocation before it ever reaches us; this is
  // the fallback for an older backend that still ships the raw payload.
  const invocation = skillInvocationText(textContent)

  if (invocation) {
    return { displayText: invocation }
  }

  const marker = textContent.match(ATTACHED_CONTEXT_MARKER_RE)

  if (!marker || marker.index === undefined) {
    return { displayText: textContent.replace(CONTEXT_WARNINGS_MARKER_RE, '').trim() }
  }

  const visibleText = textContent.slice(0, marker.index).replace(CONTEXT_WARNINGS_MARKER_RE, '').trim()
  const attachedContext = textContent.slice(marker.index + marker[0].length)
  const refs = [...new Set(Array.from(attachedContext.matchAll(CONTEXT_REF_RE)).map(match => match[0]))]

  // The prose keeps the `@file:` token the user typed, so it already chips in
  // place. Only hoist a ref the prose is missing — a turn persisted by an older
  // backend that stripped the tokens. Re-listing an inline ref would chip twice.
  const missing = refs.filter(ref => !visibleText.includes(ref))
  const displayText = [missing.join('\n'), visibleText].filter(Boolean).join('\n\n') || visibleText

  return {
    displayText,
    ...(missing.length > 0 && visibleText ? { rewindExpectedText: visibleText } : {})
  }
}

export const PROCESS_NOTIFICATION_RE = /^\[IMPORTANT: Background process [\s\S]*\]$/

const AUTO_CONTINUE_NOTE_PREFIX = '[System note: Your previous turn was interrupted mid-run'
const COMPACTION_SUMMARY_PREFIX_RE = /^\[CONTEXT (?:COMPACTION\s*[—–-]|SUMMARY\]:)/i
const COMPACTION_SUMMARY_PREFIXES = [
  '[CONTEXT COMPACTION — REFERENCE ONLY]',
  '[CONTEXT COMPACTION -- REFERENCE ONLY]',
  '[CONTEXT COMPACTION - REFERENCE ONLY]',
  '[CONTEXT SUMMARY]:',
  '[PRIOR CONTEXT — for reference only; not a new message]',
  '[PRIOR CONTEXT -- for reference only; not a new message]'
]
const COMPACTION_SUMMARY_MERGED_DELIMITER = '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]'

const COMPRESSION_CONTINUATION_CONTENTS = new Set([
  'Continue from the compressed conversation context above. This marker exists because no human user turn was available.',
  'Continue from the compressed conversation context above. This marker exists because the compacted transcript contained no preserved user turn.'
])

/** True when a `role === 'user'` text body is a context-compaction summary
 *  (mirroring backend `_is_compaction_summary_row` in `tui_gateway/server.py`). */
export function isCompactionSummaryText(text: string): boolean {
  const trimmed = text.trim()

  if (!trimmed) {
    return false
  }

  if (
    COMPACTION_SUMMARY_PREFIX_RE.test(trimmed) ||
    COMPACTION_SUMMARY_PREFIXES.some(prefix => trimmed.startsWith(prefix))
  ) {
    return true
  }

  return trimmed.includes(COMPACTION_SUMMARY_MERGED_DELIMITER)
}

/** Strip one or more leading `[System: ...]` gateway bookkeeping markers from
 *  a `role === 'user'` text body (mirroring backend `_strip_leading_system_markers`
 *  in `tui_gateway/server.py`). Returns `""` when the message contains only
 *  standalone `[System: ...]` marker(s); returns the remaining user text when
 *  alternation repair merged a marker with a real user turn. */
export function stripLeadingSystemMarkers(text: string): string {
  let remaining = text.trim()

  if (!/^\[System:/i.test(remaining)) {
    return remaining
  }

  while (/^\[System:/i.test(remaining)) {
    const closeIdx = remaining.indexOf(']')

    if (closeIdx === -1) {
      return ''
    }

    const afterClose = remaining.slice(closeIdx + 1)

    if (!afterClose.trim()) {
      return ''
    }

    if (afterClose[0] === '\n' || afterClose[0] === '\r') {
      remaining = afterClose.trimStart()

      continue
    }

    if (remaining.endsWith(']') && !remaining.includes('\n')) {
      return ''
    }

    // Handle a multi-line marker (e.g. personality prompt containing `[...]`)
    // merged with a real user turn separated by a blank line.
    const blankSep = /\]\s*\r?\n\s*\r?\n/.exec(remaining)

    if (blankSep) {
      remaining = remaining.slice(blankSep.index + blankSep[0].length).trimStart()

      continue
    }

    if (remaining.endsWith(']')) {
      return ''
    }

    return afterClose.trim()
  }

  return remaining
}

/** True for one or more standalone `[System: ...]` gateway bookkeeping markers
 *  (e.g. personality pivots or chained markers), false when real user text
 *  follows after the closing bracket (merged `[System: ...]\n\n<user text>`). */
export function isStandaloneSystemMarker(text: string): boolean {
  const trimmed = text.trim()

  return /^\[System:/i.test(trimmed) && stripLeadingSystemMarkers(trimmed) === ''
}

/** True when a `role === 'user'` text body is model-facing synthetic
 *  scaffolding that backend `_is_countable_user_turn` excludes from rewind
 *  ordinal indexing. */
export function isSyntheticNonCountableUserText(text: string): boolean {
  const trimmed = text.trim()

  if (!trimmed) {
    return false
  }

  return (
    trimmed.startsWith('model_switch:') ||
    trimmed.startsWith(AUTO_CONTINUE_NOTE_PREFIX) ||
    isStandaloneSystemMarker(trimmed) ||
    isCompactionSummaryText(trimmed) ||
    COMPRESSION_CONTINUATION_CONTENTS.has(trimmed) ||
    PROCESS_NOTIFICATION_RE.test(trimmed)
  )
}

function transcriptContent(displayKind: SessionMessage['display_kind'], content: string): string | null {
  return displayKind === 'hidden' ? null : content
}

// A remote backend older than this app serves display_metadata as raw JSON text,
// and `in` throws on a primitive — which used to fail the whole session resume.
function parseDisplayMetadata(metadata: SessionMessage['display_metadata']): null | Record<string, unknown> {
  let parsed: unknown = metadata

  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }

  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
}

function timelineTaskCount(metadata: SessionMessage['display_metadata']): number | undefined {
  const count = parseDisplayMetadata(metadata)?.task_count

  return typeof count === 'number' ? count : undefined
}

export function messageReactions(metadata: SessionMessage['display_metadata']): MessageReaction[] {
  const reactions = parseDisplayMetadata(metadata)?.reactions

  if (!Array.isArray(reactions)) {
    return []
  }

  return reactions.filter(
    (r): r is MessageReaction => Boolean(r) && typeof r === 'object' && typeof (r as MessageReaction).emoji === 'string'
  )
}

const SYSTEM_MODEL_SWITCH_RE =
  /^\[System:\s*The active model for this chat has changed to\s+([^\s\]]+)(?:\s+via provider\s+([^\s\]]+))?[\s\S]*?\]$/i

export function parseSystemModelSwitch(text: string): { model: string; provider?: string } | null {
  if (!isStandaloneSystemMarker(text)) {
    return null
  }

  const match = text.trim().match(SYSTEM_MODEL_SWITCH_RE)

  if (!match) {
    return null
  }

  return {
    model: match[1].replace(/[.,;]+$/, '').trim(),
    provider: match[2]?.replace(/[.,;]+$/, '').trim() || undefined
  }
}

export function formatModelSwitchToken(info: { model: string; provider?: string }): string {
  return `model_switch:${info.provider ?? ''}|${info.model}`
}

function timelineDisplayContent(
  message: SessionMessage,
  content: string,
  effectiveDisplayKind: SessionMessage['display_kind']
): string {
  if (effectiveDisplayKind === 'model_switch') {
    const parsed = parseSystemModelSwitch(content)

    if (parsed) {
      return formatModelSwitchToken(parsed)
    }

    const meta = parseDisplayMetadata(message.display_metadata)
    const metaModel = typeof meta?.model === 'string' ? meta.model.trim() : ''
    const metaProvider = typeof meta?.provider === 'string' ? meta.provider.trim() : ''

    if (metaModel) {
      return formatModelSwitchToken({ model: metaModel, provider: metaProvider || undefined })
    }

    return translateNow('ui.systemMessage.modelChanged')
  }

  if (message.role === 'user') {
    const parsed = parseSystemModelSwitch(content)

    if (parsed) {
      return formatModelSwitchToken(parsed)
    }
  }

  if (effectiveDisplayKind === 'auto_continue') {
    return translateNow('chatExtras.systemEvents.resumedInterruptedTurn')
  }

  if (effectiveDisplayKind === 'turn_interrupted') {
    return content.trim() || translateNow('ui.systemMessage.interruptedByUser')
  }

  if (effectiveDisplayKind === 'async_delegation_complete') {
    const count = timelineTaskCount(message.display_metadata)

    return count === undefined
      ? translateNow('chatExtras.systemEvents.backgroundWorkFinished')
      : translateNow('chatExtras.systemEvents.backgroundAgentsFinished', count)
  }

  return content
}

const STREAM_PART: Record<'reasoning' | 'text', (text: string) => ChatMessagePart> = {
  reasoning: reasoningPart,
  text: textPart
}

// Coalesce a streaming delta into the most recent same-type part within the
// current segment, where a segment is bounded by any non-streaming part (a
// tool call, image, …). The opposite streaming channel (text <-> reasoning) is
// transparent, so a reasoning burst between two content deltas can't shred one
// sentence into text / Thinking / text — the fragmentation models that
// interleave reasoning_content + content otherwise produce. Tool calls still
// open a fresh part, preserving narration order across steps.
function appendStreamPart(
  parts: ChatMessagePart[],
  type: 'reasoning' | 'text',
  delta: string
): { index: number; parts: ChatMessagePart[] } {
  const next = [...parts]

  for (let i = next.length - 1; i >= 0; i--) {
    const part = next[i]

    if (part.type === type) {
      next[i] = { ...part, text: `${(part as { text: string }).text}${delta}` } as ChatMessagePart

      return { index: i, parts: next }
    }

    if (part.type !== 'text' && part.type !== 'reasoning') {
      break
    }
  }

  next.push(STREAM_PART[type](delta))

  return { index: next.length - 1, parts: next }
}

export function appendTextPart(parts: ChatMessagePart[], delta: string): ChatMessagePart[] {
  return appendStreamPart(parts, 'text', delta).parts
}

export function appendReasoningPart(parts: ChatMessagePart[], delta: string): ChatMessagePart[] {
  return appendStreamPart(parts, 'reasoning', delta).parts
}

export function appendAssistantTextPart(parts: ChatMessagePart[], delta: string): ChatMessagePart[] {
  const { index, parts: next } = appendStreamPart(parts, 'text', delta)
  const part = next[index]

  if (part?.type !== 'text') {
    return next
  }

  const mayContainMedia =
    delta.includes('MEDIA:') || delta.includes('DIA:') || delta.includes('EDIA:') || delta.includes('IA:')

  if (mayContainMedia || part.text.includes('MEDIA:')) {
    const rendered = renderMediaTags(part.text)

    if (rendered !== part.text) {
      next[index] = { ...part, text: rendered }
    }
  }

  return next
}

export function hasToolPart(message: ChatMessage): boolean {
  return message.parts.some(part => part.type === 'tool-call')
}

function toolId(payload: GatewayEventPayload | undefined): string {
  return payload?.tool_id || payload?.tool_call_id || payload?.id || ''
}

let liveToolCounter = 0

function nextLiveToolId(name: string): string {
  liveToolCounter += 1

  return `live-tool:${name}:${liveToolCounter}`
}

function firstStringField(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key]

    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }

  return ''
}

function normalizeToolMatchValue(value: string): string {
  return normalize(value)
}

function collectToolMatchValues(query: string, context: string, preview: string): string[] {
  return [...new Set([query, context, preview].map(normalizeToolMatchValue).filter(Boolean))]
}

function toolPayloadMatchValues(payload: GatewayEventPayload | undefined): string[] {
  const payloadArgs = liveToolArgs(payload)
  // `question` is clarify's identifying arg: a synthetic row hydrated from
  // `clarify.request` (a fresh request id) must correlate with the `tool.start`
  // row (the model's tool_call_id) so the two ids don't produce a duplicate
  // clarify card — same correlation ClarifyToolPending uses for request↔args.
  const query = firstStringField(payloadArgs, ['search_term', 'query', 'question', 'command', 'code', 'path'])
  const context = typeof payload?.context === 'string' ? payload.context.trim() : ''
  const preview = typeof payload?.preview === 'string' ? payload.preview.trim() : ''

  return collectToolMatchValues(query, context, preview)
}

function toolPartMatchValues(part: ChatMessagePart): string[] {
  if (part.type !== 'tool-call' || !part.args || typeof part.args !== 'object') {
    return []
  }

  const args = part.args as Record<string, unknown>
  const query = firstStringField(args, ['search_term', 'query', 'question', 'command', 'code', 'path'])
  const context = typeof args.context === 'string' ? args.context.trim() : ''
  const preview = typeof args.preview === 'string' ? args.preview.trim() : ''

  return collectToolMatchValues(query, context, preview)
}

function hasToolMatchOverlap(left: string[], right: string[]): boolean {
  if (!left.length || !right.length) {
    return false
  }

  const rightSet = new Set(right)

  return left.some(value => rightSet.has(value))
}

function findToolPartIndex(
  parts: ChatMessagePart[],
  name: string,
  stableId: string,
  payload: GatewayEventPayload | undefined,
  phase: 'running' | 'complete'
): number {
  const matchValues = toolPayloadMatchValues(payload)
  const overlaps = (index: number) => hasToolMatchOverlap(matchValues, toolPartMatchValues(parts[index]))

  if (stableId) {
    const stableIndex = parts.findIndex(part => part.type === 'tool-call' && part.toolCallId === stableId)

    if (stableIndex >= 0) {
      return stableIndex
    }

    // Some live streams start without an id, then complete with one. Fall
    // through to pending same-name/context matching so the completion updates
    // the synthetic live row instead of appending a duplicate completed row.
    if (phase === 'running' && !matchValues.length) {
      return -1
    }
  }

  const pendingIndices = parts
    .map((part, index) => ({ part, index }))
    .filter(({ part }) => part.type === 'tool-call' && part.toolName === name && part.result === undefined)
    .map(({ index }) => index)

  if (pendingIndices.length === 0) {
    return -1
  }

  if (matchValues.length) {
    const contextualIndex = pendingIndices.find(overlaps)

    if (contextualIndex !== undefined) {
      return contextualIndex
    }
  }

  if (pendingIndices.length === 1) {
    const [singlePendingIndex] = pendingIndices

    if (phase === 'running' && matchValues.length && !overlaps(singlePendingIndex)) {
      return stableId ? singlePendingIndex : -1
    }

    return singlePendingIndex
  }

  // Completion events without stable IDs frequently arrive after multiple
  // same-name starts (parallel tool calls). Resolve them oldest-first so we
  // don't collapse an entire burst into a single row.
  if (phase === 'complete') {
    return pendingIndices[0]
  }

  if (stableId) {
    return pendingIndices[0]
  }

  // For progress/running events with no stable id, update the most-recent
  // pending same-name tool instead of creating a phantom extra row.
  return pendingIndices.at(-1) ?? -1
}

// Carry todo state across sparse progress payloads: if this todo event lacks
// a `todos` field, fall back to whatever we previously stored on the part.
function carryTodos(payload: GatewayEventPayload | undefined, ...prev: unknown[]): { todos: unknown } | undefined {
  if (payload && Object.hasOwn(payload, 'todos')) {
    const next = parseTodos(payload.todos)

    return next === null ? undefined : { todos: next }
  }

  if (payload?.name !== 'todo') {
    return undefined
  }

  for (const p of prev) {
    const carried = parseTodos(recordFromUnknown(p)?.todos)

    if (carried !== null) {
      return { todos: carried }
    }
  }

  return undefined
}

function toolArgs(payload: GatewayEventPayload | undefined, prevArgs?: unknown): Record<string, unknown> {
  const prev = parseMaybeJsonObject(prevArgs)
  const eventArgs = liveToolArgs(payload)

  return {
    ...prev,
    ...eventArgs,
    ...(payload?.context ? { context: payload.context } : {}),
    ...(payload?.preview ? { preview: payload.preview } : {}),
    ...carryTodos(payload, prevArgs)
  }
}

function toolResult(
  payload: GatewayEventPayload | undefined,
  prevResult?: unknown,
  prevArgs?: unknown
): Record<string, unknown> {
  const parsedResult = parseMaybeJsonObject(payload?.result)

  return {
    ...parsedResult,
    ...(payload?.inline_diff ? { inline_diff: payload.inline_diff } : {}),
    ...(payload?.summary ? { summary: payload.summary } : {}),
    ...(payload?.message ? { message: payload.message } : {}),
    ...(payload?.preview ? { preview: payload.preview } : {}),
    ...(payload?.duration_s !== undefined ? { duration_s: payload.duration_s } : {}),
    ...carryTodos(payload, prevResult, prevArgs),
    ...(payload?.error ? { error: payload.error } : {})
  }
}

export function upsertToolPart(
  parts: ChatMessagePart[],
  payload: GatewayEventPayload | undefined,
  phase: 'running' | 'complete'
): ChatMessagePart[] {
  const stableId = toolId(payload)
  const name = payload?.name || 'tool'
  const next = [...parts]

  const index = findToolPartIndex(next, name, stableId, payload, phase)

  const prev = index >= 0 ? next[index] : null
  const prevArgs = prev && 'args' in prev ? prev.args : undefined
  const prevResult = prev && 'result' in prev ? prev.result : undefined
  const args = toolArgs(payload, prevArgs)

  const id =
    stableId ||
    (prev && 'toolCallId' in prev && typeof prev.toolCallId === 'string' ? prev.toolCallId : '') ||
    nextLiveToolId(name)

  const base = {
    type: 'tool-call' as const,
    toolCallId: id,
    toolName: name,
    args: args as never,
    argsText: JSON.stringify(args),
    ...(phase === 'complete' && { result: toolResult(payload, prevResult, prevArgs), isError: Boolean(payload?.error) })
  } satisfies ChatMessagePart

  if (index === -1) {
    return [...next, base]
  }

  next[index] = { ...next[index], ...base }

  return next
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function parseMaybeJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }

  if (typeof value !== 'string' || !value.trim()) {
    return {}
  }

  try {
    const parsed = JSON.parse(value)

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function firstNonEmptyObject(...values: unknown[]): Record<string, unknown> {
  for (const value of values) {
    const parsed = parseMaybeJsonObject(value)

    if (Object.keys(parsed).length > 0) {
      return parsed
    }
  }

  return {}
}

function liveToolArgs(payload: GatewayEventPayload | undefined): Record<string, unknown> {
  const direct = firstNonEmptyObject(payload?.args, payload?.arguments)
  const input = firstNonEmptyObject(payload?.input)
  const fn = recordFromUnknown(input.function)

  const nested = firstNonEmptyObject(
    input.args,
    input.arguments,
    input.parameters,
    input.input,
    fn?.arguments,
    fn?.args,
    fn?.parameters
  )

  return {
    ...input,
    ...nested,
    ...direct
  }
}

function parseStoredToolResult(content: unknown): unknown {
  if (content && typeof content === 'object') {
    return content
  }

  const textContent = textFromUnknown(content)

  if (!textContent.trim()) {
    return ''
  }

  try {
    return JSON.parse(textContent)
  } catch {
    return textContent
  }
}

function toolPartFromStoredCall(call: unknown, fallbackIndex: number): ChatMessagePart {
  const row = recordFromUnknown(call) ?? {}
  const fn = recordFromUnknown(row.function)
  const id = String(row.id || row.tool_call_id || `stored-tool-${fallbackIndex}`)

  const toolName = String(
    row.name || row.tool_name || fn?.name || (recordFromUnknown(row.input)?.name as string | undefined) || 'tool'
  )

  const args = firstNonEmptyObject(fn?.arguments, row.arguments, row.args, row.input)

  return {
    type: 'tool-call',
    toolCallId: id,
    toolName,
    args: args as never,
    argsText: Object.keys(args).length ? JSON.stringify(args) : ''
  }
}

function applyStoredToolResult(messages: ChatMessage[], toolMessage: SessionMessage): boolean {
  const toolCallId = toolMessage.tool_call_id || undefined
  const toolName = toolMessage.tool_name || toolMessage.name || 'tool'
  const content = toolMessage.content || toolMessage.text || toolMessage.context || toolMessage.name

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]

    if (message.role !== 'assistant') {
      continue
    }

    const partIndex = message.parts.findIndex(
      part =>
        part.type === 'tool-call' &&
        ((toolCallId && part.toolCallId === toolCallId) || (!toolCallId && part.toolName === toolName))
    )

    if (partIndex < 0) {
      continue
    }

    const parts = [...message.parts]
    const existing = parts[partIndex]
    parts[partIndex] = {
      ...existing,
      result: parseStoredToolResult(content),
      isError: false
    } as ChatMessagePart
    messages[i] = { ...message, parts }

    return true
  }

  return false
}

function applyStoredToolResultToParts(parts: ChatMessagePart[], toolMessage: SessionMessage): ChatMessagePart[] | null {
  const toolCallId = toolMessage.tool_call_id || undefined
  const toolName = toolMessage.tool_name || toolMessage.name || 'tool'
  const content = toolMessage.content || toolMessage.text || toolMessage.context || toolMessage.name

  const partIndex = parts.findIndex(
    part =>
      part.type === 'tool-call' &&
      ((toolCallId && part.toolCallId === toolCallId) || (!toolCallId && part.toolName === toolName))
  )

  if (partIndex < 0) {
    return null
  }

  const next = [...parts]
  const existing = next[partIndex]
  next[partIndex] = {
    ...existing,
    result: parseStoredToolResult(content),
    isError: false
  } as ChatMessagePart

  return next
}

function storedToolMessagePart(toolMessage: SessionMessage, fallbackIndex: number): ChatMessagePart {
  const name = toolMessage.tool_name || toolMessage.name || 'tool'
  const context = textFromUnknown(toolMessage.context || toolMessage.text || toolMessage.content || '')
  const args = context ? { context } : {}

  return {
    type: 'tool-call',
    toolCallId: toolMessage.tool_call_id || `stored-tool-message-${fallbackIndex}`,
    toolName: name,
    args: args as never,
    argsText: Object.keys(args).length ? JSON.stringify(args) : '',
    result: context ? { context } : {},
    isError: false
  }
}

function withUniqueToolCallIds(messages: ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>()

  return messages.map(message => {
    let changed = false

    const parts = message.parts.map((part, index) => {
      if (part.type !== 'tool-call') {
        return part
      }

      const id = part.toolCallId || `${message.id}-tool-${index}`

      if (!seen.has(id)) {
        seen.add(id)

        if (part.toolCallId) {
          return part
        }

        changed = true

        return { ...part, toolCallId: id } as ChatMessagePart
      }

      changed = true
      const uniqueId = `${id}-${message.id}-${index}`
      seen.add(uniqueId)

      return { ...part, toolCallId: uniqueId } as ChatMessagePart
    })

    return changed ? { ...message, parts } : message
  })
}

export function toChatMessages(messages: SessionMessage[], tipSessionId?: string | null): ChatMessage[] {
  const result: ChatMessage[] = []
  let pendingToolParts: ChatMessagePart[] = []
  let pendingToolTimestamp: number | undefined
  let pendingToolLineage: { compacted?: boolean; rewindable?: boolean; sessionId?: string } = {}
  let activeAssistantIndex: null | number = null
  const normalizedTipSessionId = tipSessionId?.trim() || undefined

  const lineageFor = (message: SessionMessage): { compacted?: boolean; rewindable?: boolean; sessionId?: string } => {
    const msgSessionId =
      typeof message.session_id === 'string' && message.session_id.trim() ? message.session_id.trim() : undefined
    const compacted = Boolean(message.compacted)
    const isAncestorRow = Boolean(msgSessionId && normalizedTipSessionId && msgSessionId !== normalizedTipSessionId)
    const rewindable = message.rewindable === false || compacted || isAncestorRow ? false : message.rewindable

    return {
      ...(msgSessionId ? { sessionId: msgSessionId } : {}),
      ...(compacted ? { compacted: true } : {}),
      ...(rewindable === false ? { rewindable: false } : {})
    }
  }

  const clearPendingTools = () => {
    pendingToolParts = []
    pendingToolTimestamp = undefined
    pendingToolLineage = {}
  }

  const appendPartsToActiveAssistant = (parts: ChatMessagePart[], timestamp?: number): boolean => {
    if (activeAssistantIndex === null) {
      return false
    }

    const active = result[activeAssistantIndex]

    if (!active || active.role !== 'assistant') {
      activeAssistantIndex = null

      return false
    }

    active.parts = [...active.parts, ...parts]
    active.timestamp = timestamp ?? active.timestamp

    return true
  }

  const flushPendingTools = (index: number) => {
    if (!pendingToolParts.length) {
      return
    }

    if (!appendPartsToActiveAssistant(pendingToolParts, pendingToolTimestamp)) {
      result.push({
        id: `${pendingToolTimestamp || Date.now()}-${index}-tools`,
        role: 'assistant',
        parts: pendingToolParts,
        timestamp: pendingToolTimestamp,
        ...pendingToolLineage
      })
      activeAssistantIndex = result.length - 1
    }

    clearPendingTools()
  }

  messages.forEach((message, index) => {
    const lineage = lineageFor(message)

    if (message.role === 'tool') {
      const updatedPendingToolParts = applyStoredToolResultToParts(pendingToolParts, message)

      if (updatedPendingToolParts) {
        pendingToolParts = updatedPendingToolParts

        return
      }

      if (applyStoredToolResult(result, message)) {
        return
      }

      if (!pendingToolParts.length) {
        pendingToolLineage = lineage
      }

      pendingToolParts = [...pendingToolParts, storedToolMessagePart(message, index)]
      pendingToolTimestamp ??= message.timestamp

      return
    }

    const content = message.content || message.text || message.context || message.name
    const rawUserText = message.role === 'user' ? textFromUnknown(content).trim() : ''
    const startsWithSystemMarker = message.role === 'user' && /^\[System:/i.test(rawUserText)
    const strippedMergedUserText = startsWithSystemMarker ? stripLeadingSystemMarkers(rawUserText) : ''

    // Mirror WS `_history_to_messages` (`tui_gateway/server.py:8693-8735`):
    // legacy SQLite rows where alternation repair merged a `model_switch` (or
    // hidden `[System: ...]`) marker with a real user turn must promote back to
    // a visible `role: 'user'` turn with the leading marker(s) stripped so REST
    // and WS produce identical bubbles and rewind ordinals.
    const isMergedMarkerUser =
      startsWithSystemMarker &&
      Boolean(strippedMergedUserText) &&
      (!message.display_kind || message.display_kind === 'model_switch' || message.display_kind === 'hidden')

    const displayResult = isMergedMarkerUser
      ? displayContentForMessage('user', strippedMergedUserText)
      : displayContentForMessage(message.role, content)
    const trimmedRawDisplay = displayResult.displayText.trim()

    const baseDisplayKind = isMergedMarkerUser ? undefined : message.display_kind

    const isLegacyAutoContinue =
      message.role === 'user' && !baseDisplayKind && trimmedRawDisplay.startsWith(AUTO_CONTINUE_NOTE_PREFIX)

    const effectiveDisplayKind = baseDisplayKind || (isLegacyAutoContinue ? 'auto_continue' : undefined)

    // Drop model-only synthetic user scaffolding that REST `db.get_messages`
    // ships without running WS `_history_to_messages` (standalone/chained
    // `[System:...]` non-model-switch markers, compaction summaries, and
    // continuation fillers).
    if (
      message.role === 'user' &&
      !effectiveDisplayKind &&
      !parseSystemModelSwitch(trimmedRawDisplay) &&
      (isStandaloneSystemMarker(trimmedRawDisplay) ||
        isCompactionSummaryText(trimmedRawDisplay) ||
        COMPRESSION_CONTINUATION_CONTENTS.has(trimmedRawDisplay))
    ) {
      flushPendingTools(index)
      activeAssistantIndex = null

      return
    }

    const rawDisplayContent = transcriptContent(
      effectiveDisplayKind,
      timelineDisplayContent(message, displayResult.displayText, effectiveDisplayKind)
    )

    if (effectiveDisplayKind === 'turn_error') {
      flushPendingTools(index)
      activeAssistantIndex = null
      const metadataError = parseDisplayMetadata(message.display_metadata)?.error
      const errorText =
        (typeof metadataError === 'string' && metadataError.trim()) ||
        rawDisplayContent?.trim() ||
        translateNow('chatExtras.hermesReportedError')
      const rowId = message.row_id ?? (typeof message.id === 'number' ? message.id : undefined)

      result.push({
        id:
          rowId !== undefined
            ? `row-${rowId}-assistant`
            : `${message.timestamp || Date.now()}-${index}-assistant-error`,
        role: 'assistant',
        parts: [],
        error: errorText,
        pending: false,
        timestamp: message.timestamp,
        ...(rowId !== undefined ? { rowId } : {}),
        ...lineage
      })

      return
    }

    const isBareSystemModelSwitch =
      message.role === 'user' && typeof rawDisplayContent === 'string' && rawDisplayContent.startsWith('model_switch:')

    const isSyntheticUserDisplayKind =
      message.role === 'user' && Boolean(effectiveDisplayKind) && effectiveDisplayKind !== 'skill_invocation'

    const displayRole =
      effectiveDisplayKind === 'model_switch' ||
      effectiveDisplayKind === 'async_delegation_complete' ||
      effectiveDisplayKind === 'auto_continue' ||
      effectiveDisplayKind === 'turn_interrupted' ||
      isBareSystemModelSwitch ||
      isSyntheticUserDisplayKind
        ? 'system'
        : message.role

    if (displayRole !== 'assistant') {
      flushPendingTools(index)
      activeAssistantIndex = null
    }

    // Persisted user turns carry `@image:<path>` directive lines inline in
    // the text (see tui_gateway/server.py's persist-time rewrite). The
    // read-only bubble clamps its body to ~2 lines, and a large inline image
    // thumbnail pushes any caption text below the clamp's visible area — so
    // pull image refs out into `attachmentRefs` (same shape the local
    // optimistic composer already uses) and render them via the dedicated
    // attachments row below the bubble instead.
    const imageRefExtraction = displayRole === 'user' && rawDisplayContent ? extractImageRefs(rawDisplayContent) : null
    const displayContent = imageRefExtraction ? imageRefExtraction.cleanedText : rawDisplayContent
    const extractedAttachmentRefs = imageRefExtraction?.refs.length ? imageRefExtraction.refs : undefined

    const parts: ChatMessagePart[] = []

    const reasoning =
      message.reasoning ||
      message.reasoning_content ||
      (typeof message.reasoning_details === 'string' ? message.reasoning_details : '')

    if (reasoning && message.role === 'assistant') {
      parts.push(reasoningPart(reasoning))
    }

    if (displayContent) {
      parts.push(displayRole === 'assistant' ? assistantTextPart(displayContent) : textPart(displayContent))
    }

    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      parts.push(...message.tool_calls.map((call, callIndex) => toolPartFromStoredCall(call, callIndex)))
    }

    if (!parts.length && !extractedAttachmentRefs?.length) {
      if (message.role !== 'assistant') {
        flushPendingTools(index)
        activeAssistantIndex = null
      }

      return
    }

    const isToolOnlyAssistant =
      message.role === 'assistant' && parts.length > 0 && parts.every(part => part.type === 'tool-call')

    if (isToolOnlyAssistant) {
      if (!pendingToolParts.length) {
        pendingToolLineage = lineage
      }

      pendingToolParts = [...pendingToolParts, ...parts]
      pendingToolTimestamp ??= message.timestamp

      return
    }

    if (displayRole === 'assistant') {
      if (pendingToolParts.length) {
        if (!appendPartsToActiveAssistant(pendingToolParts, message.timestamp ?? pendingToolTimestamp)) {
          parts.unshift(...pendingToolParts)
        }

        clearPendingTools()
      }

      const activeAssistant =
        activeAssistantIndex !== null && result[activeAssistantIndex]?.role === 'assistant'
          ? result[activeAssistantIndex]
          : null

      const sameAssistantLineage = Boolean(
        activeAssistant &&
        activeAssistant.sessionId === lineage.sessionId &&
        Boolean(activeAssistant.compacted) === Boolean(lineage.compacted) &&
        (activeAssistant.rewindable ?? true) === (lineage.rewindable ?? true)
      )

      const currentHasToolCall = parts.some(part => part.type === 'tool-call')
      const activeHasToolCall = Boolean(activeAssistant?.parts.some(part => part.type === 'tool-call'))

      if (activeAssistant && sameAssistantLineage && (currentHasToolCall || activeHasToolCall)) {
        activeAssistant.parts = [...activeAssistant.parts, ...parts]
        activeAssistant.timestamp = message.timestamp ?? activeAssistant.timestamp
        const mergedReactions = messageReactions(message.display_metadata)

        if (mergedReactions.length) {
          activeAssistant.reactions = mergedReactions
        }

        const mergedRowId = message.row_id ?? (typeof message.id === 'number' ? message.id : undefined)

        if (activeAssistant.rowId === undefined && mergedRowId !== undefined) {
          activeAssistant.rowId = mergedRowId
        }

        return
      }
    } else {
      flushPendingTools(index)
    }

    const reactions = messageReactions(message.display_metadata)
    // Gateway resume names the durable row id `row_id`; the REST transcript
    // prefetch ships the same messages.id as a numeric `id`. Either one lets
    // reactions address this exact row later — and gives persisted messages a
    // globally unique, stable id that never collides across branches or shifts
    // when hidden rows are filtered.
    const rowId = message.row_id ?? (typeof message.id === 'number' ? message.id : undefined)

    result.push({
      id:
        rowId !== undefined
          ? `row-${rowId}-${displayRole}`
          : `${message.timestamp || Date.now()}-${index}-${displayRole}`,
      role: displayRole,
      parts,
      timestamp: message.timestamp,
      ...(rowId !== undefined ? { rowId } : {}),
      ...(reactions.length ? { reactions } : {}),
      ...(extractedAttachmentRefs ? { attachmentRefs: extractedAttachmentRefs } : {}),
      ...(displayRole === 'user' && displayResult.rewindExpectedText
        ? { rewindExpectedText: displayResult.rewindExpectedText }
        : {}),
      ...lineage
    })

    activeAssistantIndex = displayRole === 'assistant' ? result.length - 1 : null
  })
  flushPendingTools(messages.length)

  const withoutGeneratedImageEchoes = result.map(message =>
    message.role === 'assistant' ? { ...message, parts: dedupeGeneratedImageEchoesInParts(message.parts) } : message
  )

  return withUniqueToolCallIds(
    withoutGeneratedImageEchoes.filter(
      m =>
        Boolean(m.error) ||
        chatMessageText(m).trim() ||
        m.parts.some(part => part.type !== 'text') ||
        m.attachmentRefs?.length
    )
  )
}

export function preserveLocalAssistantErrors(
  nextMessages: ChatMessage[],
  currentMessages: ChatMessage[]
): ChatMessage[] {
  // Fast path: 99.9% of transcripts have zero local assistant error messages,
  // so skip allocating Maps/Sets and cloning every message in the transcript.
  if (!currentMessages.some(message => message.role === 'assistant' && Boolean(message.error) && !message.hidden)) {
    return nextMessages
  }

  const localById = new Map(currentMessages.map(message => [message.id, message]))

  const mergedNextMessages = nextMessages.map(message => {
    if (message.role !== 'assistant' || message.error || message.hidden) {
      return message
    }

    const local = localById.get(message.id)

    if (!local || local.role !== 'assistant' || !local.error || local.hidden) {
      return message
    }

    return {
      ...message,
      error: local.error,
      pending: false
    }
  })

  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
  const normalizeAttachmentRef = (ref: string) => {
    const trimmed = ref.trim()

    // Optimistic image attachments carry inline `data:image/...` preview URLs
    // while persisted DB rows carry `@image:/path/...` refs. Normalize both to
    // a shared image-slot token so failed image turns still anchor in place
    // instead of duplicating at the bottom of the transcript on switch.
    if (trimmed.startsWith('data:image/') || trimmed.startsWith('@image:')) {
      return '@image-slot'
    }

    return trimmed
  }
  const userSignature = (message: ChatMessage) =>
    `${normalize(chatMessageText(message))}\u0000${(message.attachmentRefs ?? []).map(normalizeAttachmentRef).join('\n')}`

  const existingIds = new Set(mergedNextMessages.map(message => message.id))

  // Unanswered visible user messages across the ENTIRE transcript — not only
  // the trailing run after the last assistant. When Turn 1 fails locally
  // `(U1, E1)` and Turn 2 later succeeds `(U2, A2)`, `U1` is still followed
  // directly by `U2` (no assistant reply in between); indexing all unanswered
  // users anchors `E1` right after `U1` instead of cloning `(U1, E1)` to the
  // very bottom after `A2`.
  // Also index users whose turn ALREADY carries a persisted/projected error
  // (`erroredUsersBySig`) so a local error on that turn does not steal a later
  // unanswered duplicate prompt from `unansweredUsersBySig`.
  const unansweredUsersBySig = new Map<string, number[]>()
  const erroredUsersBySig = new Map<string, Array<{ errorNorm: string; index: number }>>()
  const nextIndexByRowId = new Map<number, number>()

  for (let index = 0; index < mergedNextMessages.length; index += 1) {
    const candidate = mergedNextMessages[index]

    if (candidate.rowId !== undefined && candidate.role === 'user' && !candidate.hidden) {
      nextIndexByRowId.set(candidate.rowId, index)
    }

    if (candidate.role !== 'user' || candidate.hidden) {
      continue
    }

    let nextVisibleRole: ChatMessage['role'] | null = null
    let nextVisibleErrorNorm = ''

    for (let probe = index + 1; probe < mergedNextMessages.length; probe += 1) {
      const nextCandidate = mergedNextMessages[probe]

      if (nextCandidate.hidden || nextCandidate.role === 'system') {
        continue
      }

      nextVisibleRole = nextCandidate.role
      nextVisibleErrorNorm =
        nextCandidate.role === 'assistant' && nextCandidate.error ? normalize(nextCandidate.error) : ''
      break
    }

    const sig = userSignature(candidate)

    if (nextVisibleRole !== 'assistant') {
      const list = unansweredUsersBySig.get(sig) ?? []
      list.push(index)
      unansweredUsersBySig.set(sig, list)
    } else if (nextVisibleErrorNorm) {
      const list = erroredUsersBySig.get(sig) ?? []
      list.push({ errorNorm: nextVisibleErrorNorm, index })
      erroredUsersBySig.set(sig, list)
    }
  }

  const nextIndexById = new Map(mergedNextMessages.map((message, index) => [message.id, index]))
  const splicesAfterIndex = new Map<number, ChatMessage[]>()
  const tailPreserved: ChatMessage[] = []
  const handledErrorIds = new Set<string>()
  const handledTailUserIds = new Set<string>()

  const turnAfterAnchorHasError = (anchorIndex: number, errorNorm: string): boolean => {
    for (let probe = anchorIndex + 1; probe < mergedNextMessages.length; probe += 1) {
      const candidate = mergedNextMessages[probe]

      if (candidate.hidden || candidate.role === 'system') {
        continue
      }

      if (candidate.role === 'user') {
        break
      }

      if (
        candidate.role === 'assistant' &&
        candidate.error &&
        (!errorNorm || normalize(candidate.error) === errorNorm)
      ) {
        return true
      }
    }

    return (splicesAfterIndex.get(anchorIndex) ?? []).some(
      candidate =>
        candidate.role === 'assistant' &&
        Boolean(candidate.error) &&
        (!errorNorm || normalize(candidate.error ?? '') === errorNorm)
    )
  }

  const leadingNextHasError = (errorNorm: string): boolean => {
    for (const candidate of mergedNextMessages) {
      if (candidate.hidden || candidate.role === 'system') {
        continue
      }

      if (candidate.role === 'user') {
        break
      }

      if (
        candidate.role === 'assistant' &&
        candidate.error &&
        (!errorNorm || normalize(candidate.error) === errorNorm)
      ) {
        return true
      }
    }

    return false
  }

  for (let index = 0; index < currentMessages.length; index += 1) {
    const message = currentMessages[index]

    if (
      message.role !== 'assistant' ||
      !message.error ||
      message.hidden ||
      existingIds.has(message.id) ||
      handledErrorIds.has(message.id)
    ) {
      continue
    }

    const normalizedErr = normalize(message.error)

    handledErrorIds.add(message.id)

    let ownerUser: ChatMessage | null = null

    for (let probe = index - 1; probe >= 0; probe -= 1) {
      const candidate = currentMessages[probe]

      if (candidate.hidden || candidate.role === 'system') {
        continue
      }

      if (candidate.role === 'user') {
        ownerUser = candidate
      }

      break
    }

    const settledError: ChatMessage = { ...message, pending: false }

    if (ownerUser) {
      const sig = userSignature(ownerUser)
      const directAnchorIndex =
        nextIndexById.get(ownerUser.id) ??
        (ownerUser.rowId !== undefined ? nextIndexByRowId.get(ownerUser.rowId) : undefined)
      const matchedUnansweredIndices = unansweredUsersBySig.get(sig)

      if (directAnchorIndex === undefined) {
        const matchedErrored = erroredUsersBySig.get(sig)
        const nextUnansweredIndex = matchedUnansweredIndices?.[0]

        if (
          matchedErrored &&
          matchedErrored.length > 0 &&
          matchedErrored[0].errorNorm === normalizedErr &&
          (nextUnansweredIndex === undefined || matchedErrored[0].index < nextUnansweredIndex)
        ) {
          matchedErrored.shift()
          continue
        }
      }

      const anchorIndex =
        directAnchorIndex !== undefined
          ? directAnchorIndex
          : matchedUnansweredIndices && matchedUnansweredIndices.length > 0
            ? matchedUnansweredIndices.shift()
            : undefined

      if (anchorIndex !== undefined) {
        if (turnAfterAnchorHasError(anchorIndex, normalizedErr)) {
          continue
        }

        // Owner user message already exists in `mergedNextMessages`: never
        // duplicate the user bubble. If the very next message is an assistant
        // reply with matching partial text and no error, attach the error in
        // place; otherwise splice the error immediately after its owner user
        // so chronological order is preserved even when newer user turns follow.
        const nextRow = mergedNextMessages[anchorIndex + 1]

        if (
          nextRow &&
          nextRow.role === 'assistant' &&
          !nextRow.hidden &&
          !nextRow.error &&
          normalize(chatMessageText(settledError)) &&
          normalize(chatMessageText(nextRow)) === normalize(chatMessageText(settledError))
        ) {
          mergedNextMessages[anchorIndex + 1] = {
            ...nextRow,
            error: settledError.error,
            pending: false
          }
          continue
        }

        const bucket = splicesAfterIndex.get(anchorIndex) ?? []
        bucket.push(settledError)
        splicesAfterIndex.set(anchorIndex, bucket)
        continue
      }

      const tailOwnerIdx = !existingIds.has(ownerUser.id)
        ? tailPreserved.findIndex(candidate => candidate.id === ownerUser.id)
        : -1

      if (tailOwnerIdx >= 0) {
        const tailAlreadyHasError = tailPreserved
          .slice(tailOwnerIdx + 1)
          .some(
            candidate =>
              candidate.role === 'assistant' &&
              Boolean(candidate.error) &&
              (!normalizedErr || normalize(candidate.error ?? '') === normalizedErr)
          )

        if (tailAlreadyHasError) {
          continue
        }
      }

      if (!existingIds.has(ownerUser.id) && !handledTailUserIds.has(ownerUser.id)) {
        handledTailUserIds.add(ownerUser.id)
        tailPreserved.push({ ...ownerUser, pending: false })
      }
    } else if (leadingNextHasError(normalizedErr)) {
      continue
    }

    tailPreserved.push(settledError)
  }

  if (splicesAfterIndex.size === 0 && tailPreserved.length === 0) {
    return mergedNextMessages
  }

  const result: ChatMessage[] = []

  for (let index = 0; index < mergedNextMessages.length; index += 1) {
    result.push(mergedNextMessages[index])
    const spliced = splicesAfterIndex.get(index)

    if (spliced) {
      result.push(...spliced)
    }
  }

  if (tailPreserved.length > 0) {
    result.push(...tailPreserved)
  }

  return result
}

export function branchGroupForUser(userMessage: ChatMessage): string {
  return `branch:${userMessage.id}`
}

/** Stamp a backend-persisted `user_row_id` onto the latest live optimistic
 *  user turn at or before `maxIndex` (skipping non-rewindable / queued /
 *  inflight-correction / queued-redirect bubbles). Idempotent: no-ops if that
 *  `rowId` is already present or the target live user turn already carries a
 *  durable `rowId`. */
export function stampLiveUserRowId(messages: ChatMessage[], userRowId?: number, maxIndex?: number): ChatMessage[] {
  if (typeof userRowId !== 'number' || !Number.isFinite(userRowId)) {
    return messages
  }

  if (messages.some(message => message.rowId === userRowId)) {
    return messages
  }

  const startIndex = maxIndex === undefined ? messages.length - 1 : Math.min(messages.length - 1, Math.floor(maxIndex))

  for (let index = startIndex; index >= 0; index -= 1) {
    const candidate = messages[index]

    if (
      candidate.role !== 'user' ||
      candidate.hidden ||
      candidate.rewindable === false ||
      candidate.compacted ||
      candidate.id.startsWith('user-queued-') ||
      candidate.id.startsWith('user-redirect-queued-') ||
      candidate.id.startsWith('user-inflight-correction-')
    ) {
      continue
    }

    if (candidate.rowId !== undefined) {
      return messages
    }

    return messages.map((message, messageIndex) =>
      messageIndex === index ? { ...message, rowId: userRowId } : message
    )
  }

  return messages
}
