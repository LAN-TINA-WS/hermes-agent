import { ActionBarPrimitive, BranchPickerPrimitive, MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { type FC, memo, type MutableRefObject, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'

import { useComposerScope } from '@/app/chat/composer/scope'
import { DirectiveContent } from '@/components/assistant-ui/directive-text'
import { messageAttachmentRefs, messageContentText } from '@/components/assistant-ui/thread/content'
import { ReactionBadge, ReactionPicker } from '@/components/assistant-ui/thread/message-reactions'
import { type RestoreMessageTarget } from '@/components/assistant-ui/thread/types'
import { useMessageReactions } from '@/components/assistant-ui/thread/use-message-reactions'
import { UserMessageText } from '@/components/assistant-ui/thread/user-message-text'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { useResizeObserver } from '@/hooks/use-resize-observer'
import { useI18n } from '@/i18n'
import { PROCESS_NOTIFICATION_RE } from '@/lib/chat-messages'
import { triggerHaptic } from '@/lib/haptics'
import { StopFilled } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { $fontSize } from '@/store/font-size'
import { notifyThreadEditOpen } from '@/store/thread-scroll'
import { isWatchWindow } from '@/store/windows'

/** True when the user has a live text highlight (drag-select / triple-click). */
export function hasTextSelection(): boolean {
  const selection = window.getSelection()

  return Boolean(selection && !selection.isCollapsed && selection.toString().length > 0)
}

export function StickyHumanMessageContainer({
  attachments,
  children,
  messageId
}: {
  attachments?: ReactNode
  children: ReactNode
  messageId?: string
}) {
  return (
    <>
      <div
        className="group/user-message relative flex w-full min-w-0 max-w-full flex-col items-end gap-0 pt-2 pb-1"
        data-message-id={messageId}
        data-role="user"
        data-slot="aui_user-message-root"
      >
        {children}
      </div>
      {attachments}
    </>
  )
}

// Shared "user bubble" base. Both the read-only message and the inline
// edit composer render the same bubble surface (rounded glass card);
// custom themes like prism-catgirl target `.composer-human-message` directly.
export const USER_BUBBLE_BASE_CLASS =
  'composer-human-message standalone-glass relative flex w-fit min-w-0 max-w-full flex-col gap-1.5 overflow-y-auto rounded-2xl border bg-(--dt-user-bubble) px-4 py-2.5 text-left [-webkit-app-region:no-drag]'

export const USER_ACTION_ICON_BUTTON_CLASS =
  'grid place-items-center rounded-md bg-transparent text-(--ui-text-secondary) transition-colors hover:bg-(--ui-control-active-background) hover:text-foreground disabled:cursor-default disabled:text-(--ui-text-quaternary) disabled:opacity-70'

export const USER_ACTION_ICON_SIZE = '0.6875rem'
export const StopGlyph = <StopFilled aria-hidden className="size-3.5 -translate-y-px" />

function isNonRewindableMetadata(id: string | undefined, custom: Record<string, unknown> | undefined): boolean {
  if (custom?.rewindable === false || custom?.compacted === true) {
    return true
  }

  return Boolean(
    id &&
    (id.startsWith('user-queued-') ||
      id.startsWith('user-redirect-queued-') ||
      id.startsWith('user-inflight-correction-'))
  )
}

/** True when an event originated inside a nested interactive control within the user bubble. */
function isInteractiveBubbleDescendant(target: EventTarget | null, currentTarget: EventTarget | null): boolean {
  if (!(target instanceof Element) || !(currentTarget instanceof Element)) {
    return false
  }

  const interactive = target.closest('button, a[href], [role="button"], input, textarea, select')

  return Boolean(interactive && interactive !== currentTarget && currentTarget.contains(interactive))
}

const ProcessNotificationNote: FC<{ text: string }> = ({ text }) => {
  const { t } = useI18n()
  const body = text.replace(/^\[IMPORTANT:\s*/, '').replace(/\]$/, '')
  const newline = body.indexOf('\n')
  const headline = (newline === -1 ? body : body.slice(0, newline)).trim()
  const detail = newline === -1 ? '' : body.slice(newline + 1).trim()

  return (
    <div className="flex max-w-[min(86%,44rem)] flex-col gap-0.5 self-center px-2 py-0.5 text-[0.6875rem] leading-5 text-muted-foreground/60">
      <span className="flex items-center gap-1.5">
        <Codicon className="shrink-0 text-muted-foreground/55" name="terminal" size="0.75rem" />
        <span className="wrap-anywhere">{headline}</span>
      </span>
      {detail && (
        <details className="pl-[1.3125rem]">
          <summary className="cursor-pointer select-none text-muted-foreground/45 hover:text-muted-foreground/70">
            {t.assistantExtras.userMessage.outputSummary}
          </summary>
          <pre
            className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[0.625rem] leading-4 text-muted-foreground/55"
            data-selectable-text="true"
          >
            {detail}
          </pre>
        </details>
      )}
    </div>
  )
}

interface ThreadUserIndex {
  latestUserId: string | null
  userOrdinals: Map<string, number>
}

// Per-messages-array cache so U mounted UserMessage rows share a single O(N)
// scan per thread update instead of running O(U*N) scans on every 33ms delta.
const threadUserIndexCache = new WeakMap<readonly unknown[], ThreadUserIndex>()

function isUnpersistedFailedThreadUser(
  messages: readonly {
    id?: string
    metadata?: { custom?: Record<string, unknown> }
    role?: string
    status?: { reason?: string; type?: string }
  }[],
  index: number
): { failed: boolean; hasLaterTurn: boolean } {
  const message = messages[index]

  if (!message || message.role !== 'user' || typeof message.metadata?.custom?.rowId === 'number') {
    return { failed: false, hasLaterTurn: false }
  }

  let sawErrorAssistant = false

  for (let i = index + 1; i < messages.length; i += 1) {
    const next = messages[i]

    if (next.role === 'system') {
      continue
    }

    if (!sawErrorAssistant && next.role === 'assistant') {
      if (next.status?.type === 'incomplete' && next.status.reason === 'error') {
        sawErrorAssistant = true

        continue
      }

      return { failed: false, hasLaterTurn: false }
    }

    if (sawErrorAssistant) {
      return { failed: true, hasLaterTurn: true }
    }

    return { failed: false, hasLaterTurn: false }
  }

  return { failed: sawErrorAssistant, hasLaterTurn: false }
}

function getThreadUserIndex(
  messages: readonly {
    content?: unknown
    id?: string
    metadata?: { custom?: Record<string, unknown> }
    role?: string
    status?: { reason?: string; type?: string }
  }[]
): ThreadUserIndex {
  const cached = threadUserIndexCache.get(messages)

  if (cached) {
    return cached
  }

  let latestUserId: string | null = null
  const userOrdinals = new Map<string, number>()
  let ordinal = 0

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]

    if (message?.role !== 'user') {
      continue
    }

    const text = messageContentText(message.content as Parameters<typeof messageContentText>[0]).trim()

    if (PROCESS_NOTIFICATION_RE.test(text)) {
      continue
    }

    if (isNonRewindableMetadata(message.id, message.metadata?.custom)) {
      continue
    }

    if (isUnpersistedFailedThreadUser(messages, i).failed) {
      continue
    }

    if (message.id) {
      latestUserId = message.id

      if (!userOrdinals.has(message.id)) {
        userOrdinals.set(message.id, ordinal)
      }
    }

    ordinal += 1
  }

  const index: ThreadUserIndex = { latestUserId, userOrdinals }
  threadUserIndexCache.set(messages, index)

  return index
}

interface ClampWork {
  entryHeight?: number
  inner: HTMLDivElement
  lastHeightRef: MutableRefObject<number>
  outer: HTMLElement
  setBodyClamped: (clamped: boolean) => void
}

// Shared FastDOM-style read→write rAF batcher for user-bubble clamp heights.
// Prevents interleaved getComputedStyle/scrollHeight reads and CSS custom-prop
// writes across multiple ResizeObserver callbacks from causing forced reflows.
const pendingClampWork = new Map<HTMLDivElement, ClampWork>()
let clampBatchRaf = 0

function flushClampBatch() {
  clampBatchRaf = 0
  const batch = [...pendingClampWork.values()]
  pendingClampWork.clear()

  const writes: {
    clamped: boolean
    fullHeight: number
    outer: HTMLElement
    setBodyClamped: (clamped: boolean) => void
  }[] = []

  // Phase 1: DOM reads only.
  for (const item of batch) {
    if (!item.inner.isConnected || !item.outer.isConnected) {
      continue
    }

    const fullHeight = Math.ceil(item.entryHeight ?? item.inner.scrollHeight)

    if (fullHeight === item.lastHeightRef.current) {
      continue
    }

    item.lastHeightRef.current = fullHeight

    // Re-read computed line-height whenever fullHeight changes so live
    // `--app-font-size` changes never compare against a stale cached value.
    const styles = getComputedStyle(item.inner)
    const lineHeight = parseFloat(styles.lineHeight) || 1.5 * parseFloat(styles.fontSize) || 20

    writes.push({
      clamped: fullHeight > lineHeight * 4 + 1,
      fullHeight,
      outer: item.outer,
      setBodyClamped: item.setBodyClamped
    })
  }

  // Phase 2: DOM writes only.
  for (const write of writes) {
    write.outer.style.setProperty('--human-msg-full', `${write.fullHeight}px`)
    write.setBodyClamped(write.clamped)
  }
}

function scheduleClampMeasure(work: ClampWork) {
  pendingClampWork.set(work.inner, work)

  if (!clampBatchRaf) {
    clampBatchRaf = requestAnimationFrame(flushClampBatch)
  }
}

export const UserMessage: FC<{
  onCancel?: () => Promise<void> | void
  onRequestRestoreConfirm?: (messageId: string, target: RestoreMessageTarget) => void
}> = memo(function UserMessage({ onCancel, onRequestRestoreConfirm }) {
  const { t } = useI18n()
  const copy = t.assistant.thread
  const messageId = useAuiState(s => s.message.id)
  const content = useAuiState(s => s.message.content)
  const messageText = messageContentText(content)

  const isLatestRunningUser = useAuiState(
    s => s.thread.isRunning && getThreadUserIndex(s.thread.messages).latestUserId === s.message.id
  )

  const runtimeUserOrdinal = useAuiState(
    s => getThreadUserIndex(s.thread.messages).userOrdinals.get(s.message.id) ?? null
  )

  const attachmentRefs = useAuiState(s => {
    const custom = (s.message.metadata?.custom ?? {}) as { attachmentRefs?: unknown }

    return messageAttachmentRefs(custom.attachmentRefs)
  })

  const isNonRewindableRow = useAuiState(s => {
    const custom = (s.message.metadata?.custom ?? {}) as Record<string, unknown>

    if (isNonRewindableMetadata(s.message.id, custom)) {
      return true
    }

    // Non-trailing unpersisted failed user turn (no durable rowId, followed by
    // an errored assistant and then later turns): cannot rewind cleanly.
    const msgs = s.thread.messages
    const idx = msgs.findIndex(m => m.id === s.message.id)

    return idx >= 0 && isUnpersistedFailedThreadUser(msgs, idx).hasLaterTurn
  })

  const { target: scrollScope } = useComposerScope()
  const [pickerOpen, setPickerOpen] = useState(false)
  const { enabled: reactionsEnabled, react, reactions: shownReactions } = useMessageReactions(messageId, 'user')

  const pickEmoji = useCallback(
    (emoji: null | string) => {
      setPickerOpen(false)
      react(emoji)
    },
    [react]
  )

  // Sticky human bubbles clamp to ~2 lines with a soft fade so a long prompt
  // doesn't dominate the viewport while the response streams underneath; the
  // clamp lifts on hover / focus (see styles.css). We measure the *unclamped*
  // inner wrapper so the ResizeObserver only fires on real content / width
  // changes, not on every frame while the outer max-height animates open.
  const clampInnerRef = useRef<HTMLDivElement | null>(null)
  const [bodyClamped, setBodyClamped] = useState(false)
  const lastClampHeightRef = useRef(-1)

  // Watch windows spectate a subagent run driven elsewhere — prompts can't be
  // edited, restored, or stopped from here. The bubble stays a button that
  // toggles the 2-line clamp so long prompts are still fully readable.
  const readOnly = isWatchWindow()
  const canRewindOrEdit = !readOnly && !isNonRewindableRow
  const [expanded, setExpanded] = useState(false)
  const clampActive = !(!canRewindOrEdit && expanded)

  const measureClamp = useCallback((entries: readonly ResizeObserverEntry[]) => {
    const inner = clampInnerRef.current
    const outer = inner?.parentElement

    if (!inner || !outer) {
      lastClampHeightRef.current = -1

      return
    }

    const entryHeight = entries.find(entry => entry.target === inner)?.borderBoxSize?.[0]?.blockSize

    // Guard before queuing a frame: if ResizeObserver already gave us the exact
    // same block height we last applied, avoid scheduling any layout work.
    if (entryHeight !== undefined && Math.ceil(entryHeight) === lastClampHeightRef.current) {
      return
    }

    scheduleClampMeasure({
      entryHeight,
      inner,
      lastHeightRef: lastClampHeightRef,
      outer,
      setBodyClamped
    })
  }, [])

  useResizeObserver(measureClamp, clampInnerRef)

  const remeasureClamp = useCallback(() => {
    lastClampHeightRef.current = -1
    measureClamp([])
  }, [measureClamp])

  const hasBody = messageText.trim().length > 0

  useEffect(() => {
    const inner = clampInnerRef.current
    const unsubscribe = $fontSize.listen(remeasureClamp)

    return () => {
      unsubscribe()

      if (inner) {
        pendingClampWork.delete(inner)
      }
    }
  }, [hasBody, remeasureClamp])

  // Injected background-process notification, not a human prompt — render the
  // compact system-style notice (after all hooks above have run).
  if (PROCESS_NOTIFICATION_RE.test(messageText.trim())) {
    return (
      <MessagePrimitive.Root
        className="flex w-full min-w-0 flex-col items-stretch"
        data-role="user"
        data-slot="aui_user-message-root"
      >
        <ProcessNotificationNote text={messageText.trim()} />
      </MessagePrimitive.Root>
    )
  }

  const showStop = !readOnly && isLatestRunningUser && Boolean(onCancel)
  // Restore (re-run this exact prompt) is available everywhere the Stop button
  // isn't — including mid-stream on older prompts, since the action interrupts
  // the live turn before rewinding, and including image-only prompts — except
  // on non-rewindable ancestor/compacted/queued/inflight rows.
  const showRestore =
    canRewindOrEdit && !showStop && Boolean(onRequestRestoreConfirm) && (hasBody || attachmentRefs.length > 0)

  const bubbleClassName = cn(
    USER_BUBBLE_BASE_CLASS,
    'cursor-pointer text-[length:var(--conversation-text-font-size)] leading-(--human-msg-line-height) text-foreground/95 transition-colors',
    'border-(--ui-stroke-tertiary) hover:border-(--ui-stroke-secondary)'
  )

  const bubbleContent = hasBody && (
    // Render the user's text through a minimal markdown pipeline:
    // backtick `code` and ``` fenced ``` blocks, with directive chips
    // (`@file:` etc.) still resolved inside the plain-text spans.
    <div
      className={cn(clampActive && 'sticky-human-clamp')}
      data-clamped={clampActive && bodyClamped ? 'true' : undefined}
    >
      {/* Match the edit composer's collapsed line box (min-h-[1.25rem]) so
          clicking to edit can't grow the bubble by a sub-pixel and reflow the
          turn 1px. */}
      <div className="min-h-[1.25rem]" ref={clampInnerRef}>
        <UserMessageText className="wrap-anywhere" text={messageText} />
      </div>
    </div>
  )

  return (
    <MessagePrimitive.Root asChild>
      <StickyHumanMessageContainer
        attachments={
          attachmentRefs.length > 0 ? (
            <div className="mt-1.5 mb-1 flex flex-wrap justify-end gap-1.5">
              <DirectiveContent text={attachmentRefs.join(' ')} />
            </div>
          ) : null
        }
        messageId={messageId}
      >
        <ActionBarPrimitive.Root
          className="relative flex w-fit max-w-[min(82%,40rem)] flex-col items-end"
          data-slot="aui_user-bubble-actions"
        >
          <div className="human-message-with-todos-wrapper flex w-fit max-w-full flex-col items-end gap-0">
            <ReactionPicker
              onOpenChange={setPickerOpen}
              onSelect={pickEmoji}
              open={pickerOpen}
              selected={shownReactions.find(reaction => reaction.author === 'user')?.emoji}
            >
              <div
                className="relative flex w-fit max-w-full items-center"
                onContextMenu={
                  // Right-click is the desktop stand-in for iOS touch-and-hold —
                  // but only when there's nothing selected. A live highlight
                  // keeps the native Copy menu (and ⌘C) instead of the picker.
                  readOnly || !reactionsEnabled
                    ? undefined
                    : event => {
                        if (hasTextSelection()) {
                          return
                        }

                        event.preventDefault()
                        setPickerOpen(true)
                      }
                }
              >
                {!canRewindOrEdit ? (
                  // Spectator or archived/compacted/queued bubble: clicking only
                  // toggles the clamp so the full prompt is readable — never
                  // opens a broken edit composer. Uses a non-<button> container
                  // so inline directive chips and zoomable images inside the
                  // bubble never produce invalid nested <button> DOM trees.
                  <Tip label={bodyClamped ? (expanded ? t.common.collapse : copy.expandMessage) : undefined}>
                    <div
                      aria-expanded={bodyClamped ? expanded : undefined}
                      className={cn(bubbleClassName, !bodyClamped && 'cursor-default')}
                      onClick={event => {
                        // Drag-select ends on mouseup→click; don't collapse the
                        // clamp just because the highlight finished.
                        if (
                          hasTextSelection() ||
                          !bodyClamped ||
                          isInteractiveBubbleDescendant(event.target, event.currentTarget)
                        ) {
                          return
                        }

                        triggerHaptic('selection')
                        setExpanded(value => !value)
                      }}
                      onKeyDown={event => {
                        if (!bodyClamped || event.target !== event.currentTarget) {
                          return
                        }

                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          triggerHaptic('selection')
                          setExpanded(value => !value)
                        }
                      }}
                      role={bodyClamped ? 'button' : undefined}
                      tabIndex={bodyClamped ? 0 : undefined}
                    >
                      {bubbleContent}
                    </div>
                  </Tip>
                ) : (
                  // Always editable — clicking opens the edit composer even while a
                  // turn streams; sending the edit reverts (interrupt + rewind).
                  // A live text highlight wins: finishing a drag-select must not
                  // open the editor and throw the selection away. Uses a
                  // `div[role="button"]` rather than `<button>` because inline
                  // `<DirectiveChip>` and `<ZoomableImage>` descendants render
                  // their own `<button>` elements.
                  <ActionBarPrimitive.Edit asChild>
                    <div
                      aria-label={copy.editMessage}
                      className={bubbleClassName}
                      onClick={event => {
                        if (hasTextSelection() || isInteractiveBubbleDescendant(event.target, event.currentTarget)) {
                          event.preventDefault()
                          event.stopPropagation()

                          return
                        }

                        triggerHaptic('selection')
                      }}
                      onKeyDown={event => {
                        if (event.target !== event.currentTarget) {
                          return
                        }

                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          event.currentTarget.click()
                        }
                      }}
                      onPointerDown={event => {
                        if (hasTextSelection() || isInteractiveBubbleDescendant(event.target, event.currentTarget)) {
                          return
                        }

                        notifyThreadEditOpen(scrollScope)
                      }}
                      role="button"
                      tabIndex={0}
                    >
                      {bubbleContent}
                    </div>
                  </ActionBarPrimitive.Edit>
                )}
                {(showStop || showRestore) && (
                  <div className="pointer-events-none absolute -left-8 top-1/2 z-10 flex -translate-y-1/2 items-center justify-center opacity-0 transition-opacity group-hover/user-message:opacity-100 group-focus-within/user-message:opacity-100">
                    {showStop ? (
                      <Tip label={copy.stop}>
                        <button
                          aria-label={copy.stop}
                          className={cn('pointer-events-auto size-5', USER_ACTION_ICON_BUTTON_CLASS)}
                          onClick={event => {
                            event.preventDefault()
                            event.stopPropagation()
                            void onCancel?.()
                          }}
                          type="button"
                        >
                          {StopGlyph}
                        </button>
                      </Tip>
                    ) : (
                      <Tip label={copy.restoreFromHere}>
                        <button
                          aria-label={copy.restoreCheckpoint}
                          className={cn('pointer-events-auto size-6', USER_ACTION_ICON_BUTTON_CLASS)}
                          onClick={event => {
                            event.preventDefault()
                            event.stopPropagation()
                            triggerHaptic('selection')
                            onRequestRestoreConfirm?.(messageId, {
                              text: messageText,
                              userOrdinal: runtimeUserOrdinal
                            })
                          }}
                          onPointerDown={event => {
                            event.preventDefault()
                            event.stopPropagation()
                          }}
                          type="button"
                        >
                          <Codicon name="discard" size="0.875rem" />
                        </button>
                      </Tip>
                    )}
                  </div>
                )}
              </div>
            </ReactionPicker>
            {/* Below the bubble, same register as the assistant action row:
                same emoji size, same vertical padding, right-aligned to the
                sent bubble. Overlaying the corner read badly in practice. */}
            <ReactionBadge
              className="justify-end gap-1.5 py-1.5 pr-1.5"
              onRetract={() => react(null)}
              reactions={shownReactions}
            />
            <BranchPickerPrimitive.Root
              className={cn(
                'checkpoint-container flex items-center gap-1 pb-0 pt-1 pl-1.5 text-[0.75rem] leading-none text-(--ui-text-tertiary)',
                readOnly && 'hidden'
              )}
              hideWhenSingleBranch
            >
              <span aria-hidden className="checkpoint-icon size-1.5 rounded-full border border-current" />
              <Tip label={copy.restorePrevious}>
                <BranchPickerPrimitive.Previous className="checkpoint-restore-text rounded-sm bg-transparent px-1 opacity-65 hover:opacity-100 disabled:hidden disabled:cursor-default">
                  {copy.restoreCheckpoint}
                </BranchPickerPrimitive.Previous>
              </Tip>
              <span className="checkpoint-divider opacity-55">
                <BranchPickerPrimitive.Number />/<BranchPickerPrimitive.Count />
              </span>
              <Tip label={copy.restoreNext}>
                <BranchPickerPrimitive.Next className="checkpoint-restore-text rounded-sm bg-transparent px-1 opacity-65 hover:opacity-100 disabled:hidden disabled:cursor-default">
                  {copy.goForward}
                </BranchPickerPrimitive.Next>
              </Tip>
            </BranchPickerPrimitive.Root>
          </div>
        </ActionBarPrimitive.Root>
      </StickyHumanMessageContainer>
    </MessagePrimitive.Root>
  )
})
