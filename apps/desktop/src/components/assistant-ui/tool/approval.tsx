'use client'

import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { type FC, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { NO_PANE_GROUP, usePaneGroup, usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { $activeTreeGroup } from '@/components/pane-shell/tree/store'
import { Button } from '@/components/ui/button'
import { CollapsibleMotion } from '@/components/ui/collapsible-motion'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { AlertCircle, ChevronDown, Loader2 } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { $gateway } from '@/store/gateway'
import { notifyError } from '@/store/notifications'
import {
  type ApprovalRequest,
  clearApprovalRequest,
  registerApprovalInlineAnchor,
  sessionApprovalInlineVisible,
  sessionApprovalRequest
} from '@/store/prompts'

import type { ToolPart } from './fallback-model'

// Inline approval control. Rendered as a compact button strip
// under the pending tool row that raised the approval (the row already shows
// the command, so the strip deliberately doesn't repeat it) instead of as a
// modal overlay.
//
// Binding is POSITIONAL, not command-matched: the desktop `tool.start` payload
// carries no structured args (only tool_id/name/context — see
// tui_gateway/server.py::_on_tool_start), so we cannot join the approval to the
// row by command string. But `approval.request` only ever fires from the
// `terminal` / `execute_code` guards and the agent thread blocks on exactly one
// approval at a time, so the single pending row of those tools IS the row that
// raised it. The command/description text comes from `$approvalRequest` (the
// event payload), which is the only place that data reliably exists.
export const APPROVAL_TOOLS = new Set(['terminal', 'execute_code'])

// Canonical gateway choices (ui-tui/src/components/prompts.tsx).
type ApprovalChoice = 'once' | 'session' | 'always' | 'deny'

const OPEN_OVERLAY_SELECTOR =
  '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper],[data-overlay-surface]'

const INTERACTIVE_INPUT_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], .xterm, .xterm-helper-textarea, .cm-editor'

// Single inline approval owner per session so parallel pending terminal/execute_code
// rows in one turn never mount duplicate InlineApprovalBars or duplicate keydown listeners.
const $inlineApprovalOwners = atom<Record<string, string>>({})

function doesPartMatchRequest(part: ToolPart, request: ApprovalRequest): boolean {
  if (!APPROVAL_TOOLS.has(part.toolName)) {
    return false
  }

  const args = part.args as { command?: unknown; code?: unknown } | undefined
  const argCmd =
    typeof args?.command === 'string' ? args.command.trim() : typeof args?.code === 'string' ? args.code.trim() : ''
  const reqCmd = request.command.trim()

  if (argCmd && reqCmd) {
    return argCmd === reqCmd || reqCmd.startsWith(argCmd) || argCmd.startsWith(reqCmd)
  }

  return true
}

function isInteractiveInputTarget(el: HTMLElement | null): boolean {
  if (!el) {
    return false
  }

  return el.isContentEditable || Boolean(el.closest(INTERACTIVE_INPUT_SELECTOR))
}

export const PendingToolApproval: FC<{ part: ToolPart }> = ({ part }) => {
  // The tool row lives in whichever session's transcript rendered it — read
  // THAT session's approval (works for the primary and every tile).
  const ownerId = useId()
  const sessionId = useStore(useSessionView().$runtimeId)
  const sessionKey = sessionId ?? ''
  const $request = useMemo(() => sessionApprovalRequest(sessionId), [sessionId])
  const request = useStore($request)
  const owners = useStore($inlineApprovalOwners)
  const eligible = Boolean(request && doesPartMatchRequest(part, request))

  useEffect(() => {
    if (!eligible) {
      return
    }

    const current = $inlineApprovalOwners.get()

    if (!current[sessionKey]) {
      $inlineApprovalOwners.set({ ...current, [sessionKey]: ownerId })
    }

    return () => {
      const latest = $inlineApprovalOwners.get()

      if (latest[sessionKey] === ownerId) {
        const next = { ...latest }
        delete next[sessionKey]
        $inlineApprovalOwners.set(next)
      }
    }
  }, [eligible, ownerId, sessionKey])

  if (!eligible || !request || owners[sessionKey] !== ownerId) {
    return null
  }

  return <InlineApprovalBar request={request} />
}

const InlineApprovalBar: FC<{ request: ApprovalRequest }> = ({ request }) => {
  useEffect(() => registerApprovalInlineAnchor(request.sessionId), [request.sessionId])

  return <ApprovalBar request={request} surface="inline" />
}

export const PendingApprovalFallback: FC = () => {
  const { t } = useI18n()
  const sessionId = useStore(useSessionView().$runtimeId)
  const $request = useMemo(() => sessionApprovalRequest(sessionId), [sessionId])
  const $inlineVisible = useMemo(() => sessionApprovalInlineVisible(sessionId), [sessionId])
  const request = useStore($request)
  const inlineVisible = useStore($inlineVisible)

  if (!request || inlineVisible) {
    return null
  }

  return (
    <div
      className="pointer-events-none absolute left-1/2 z-30 w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 origin-bottom animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-2 duration-150"
      data-slot="tool-approval-fallback"
      style={{ bottom: 'calc(var(--composer-measured-height) + 0.875rem)' }}
    >
      <div className="pointer-events-auto rounded-xl border border-primary/30 bg-(--ui-chat-surface-background) px-3 py-2 shadow-lg backdrop-blur-xl [-webkit-backdrop-filter:blur(1rem)]">
        <div className="flex min-w-0 items-center gap-2 text-sm text-primary">
          <AlertCircle className="size-4 shrink-0" />
          <span className="shrink-0 font-medium">{t.assistant.approval.jumpToApproval}</span>
          {request.description && (
            <span className="min-w-0 truncate text-(--ui-text-tertiary)">{request.description}</span>
          )}
        </div>
        <ApprovalBar request={request} surface="floating" />
      </div>
    </div>
  )
}

const isMac = typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform)

const ApprovalBar: FC<{ request: ApprovalRequest; surface: 'floating' | 'inline' }> = ({ request, surface }) => {
  const { t } = useI18n()
  const copy = t.assistant.approval
  const gateway = useStore($gateway)
  const paneVisible = usePaneVisible()
  const paneGroup = usePaneGroup()
  const barRef = useRef<HTMLDivElement>(null)
  const [submitting, setSubmitting] = useState<ApprovalChoice | null>(null)
  // "Always allow" persists the pattern to ~/.hermes/config.yaml permanently, so
  // it goes through a confirm step rather than firing straight from the menu.
  const [confirmAlways, setConfirmAlways] = useState(false)
  // The pending tool row only shows a single truncated line of the command, and
  // a pending row can't be expanded (no result yet), so the full command was
  // previously only reachable via the "Always allow" modal. Let the user reveal
  // it inline instead — "expand, Run" (2 clicks) rather than the modal dance.
  const [showCommand, setShowCommand] = useState(false)
  const busy = submitting !== null
  // false when the backend won't honor a permanent allow (tirith warning) → hide "Always allow".
  const allowPermanent = request.allowPermanent !== false
  const choices = request.choices ?? (request.smartDenied ? ['once', 'deny'] : undefined)
  const allowSession = choices ? choices.includes('session') : true
  const allowAlways = choices ? choices.includes('always') : allowPermanent
  const hasMoreOptions = allowSession || allowAlways
  const hasCommand = request.command.trim().length > 0

  const respond = useCallback(
    async (choice: ApprovalChoice) => {
      // Another bar (or the keyboard path) may have already resolved this
      // approval; the map is the single source of truth, so bail if this
      // session's request is gone.
      if (busy || !sessionApprovalRequest(request.sessionId).get()) {
        return
      }

      if (!gateway) {
        notifyError(new Error(copy.gatewayDisconnected), copy.sendFailed)

        return
      }

      setSubmitting(choice)

      try {
        await gateway.request<{ resolved?: boolean }>('approval.respond', {
          choice,
          session_id: request.sessionId ?? undefined
        })
        triggerHaptic(choice === 'deny' ? 'cancel' : 'submit')
        clearApprovalRequest(request.sessionId)
      } catch (error) {
        notifyError(error, copy.sendFailed)
        setSubmitting(null)
      }
    },
    [busy, copy.gatewayDisconnected, copy.sendFailed, gateway, request.sessionId]
  )

  // ⌘/Ctrl+Enter → Run, Esc → Reject.
  // While the confirm dialog is open, a Radix popper/menu is open, focus is in
  // an editable field or xterm, or another pane owns focus, stand down so we
  // never hijack keys or accidentally approve/deny commands from other panes.
  useEffect(() => {
    if (confirmAlways || !paneVisible) {
      return
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) {
        return
      }

      if (document.querySelector(OPEN_OVERLAY_SELECTOR)) {
        return
      }

      const activeTreeGroup = $activeTreeGroup.get()

      if (paneGroup !== NO_PANE_GROUP && activeTreeGroup !== null && paneGroup !== activeTreeGroup) {
        return
      }

      const barGroup = barRef.current?.closest<HTMLElement>('[data-tree-group]')?.dataset.treeGroup
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const targetEl = event.target instanceof HTMLElement ? event.target : null
      const focusEl = activeEl && activeEl !== document.body ? activeEl : targetEl

      if (barGroup && focusEl) {
        const focusGroup = focusEl.closest<HTMLElement>('[data-tree-group]')?.dataset.treeGroup

        if (focusGroup && focusGroup !== barGroup) {
          return
        }
      }

      if (isInteractiveInputTarget(focusEl)) {
        return
      }

      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void respond('once')
      } else if (event.key === 'Escape') {
        event.preventDefault()
        void respond('deny')
      }
    }

    window.addEventListener('keydown', onKeyDown)

    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmAlways, paneGroup, paneVisible, respond])

  return (
    <div
      className={cn(
        surface === 'inline'
          ? 'mt-1 origin-top ps-5 animate-in fade-in-0 slide-in-from-top-1 duration-150'
          : 'mt-2'
      )}
      data-slot={surface === 'inline' ? 'tool-approval-inline' : 'tool-approval-actions'}
      ref={barRef}
    >
      <div className="flex items-center gap-2.5">
        <div className="inline-flex h-6 items-stretch overflow-hidden rounded-md border border-primary/25 bg-primary/10 text-primary">
          <Button
            className="h-full gap-1 rounded-none px-2 text-xs font-medium text-primary hover:bg-primary/15 hover:text-primary"
            disabled={busy}
            onClick={() => void respond('once')}
            size="xs"
            variant="ghost"
          >
            {submitting === 'once' ? <Loader2 className="size-3 animate-spin" /> : copy.run}
            {submitting !== 'once' && <span className="text-[0.625rem] text-primary/60">{isMac ? '⌘⏎' : 'Ctrl⏎'}</span>}
          </Button>
          {hasMoreOptions && <span aria-hidden className="w-px self-stretch bg-primary/20" />}
          {hasMoreOptions && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  aria-label={copy.moreOptions}
                  className="h-full w-5 rounded-none px-0 text-primary hover:bg-primary/15 hover:text-primary"
                  disabled={busy}
                  size="xs"
                  variant="ghost"
                >
                  <ChevronDown className="size-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-44">
                {allowSession && (
                  <DropdownMenuItem onSelect={() => void respond('session')}>{copy.allowSession}</DropdownMenuItem>
                )}
                {allowAlways && (
                  <DropdownMenuItem
                    onSelect={() => {
                      // Defer one tick so the menu fully unmounts before the dialog
                      // mounts — otherwise Radix's focus-return races the dialog and
                      // dismisses it via onInteractOutside.
                      setTimeout(() => setConfirmAlways(true), 0)
                    }}
                  >
                    {copy.alwaysAllowMenu}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => void respond('deny')} variant="destructive">
                  {copy.reject}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <Button
          className="h-6 gap-1.5 rounded-md px-1.5 text-xs font-normal text-(--ui-text-tertiary) hover:text-foreground"
          disabled={busy}
          onClick={() => void respond('deny')}
          size="xs"
          variant="ghost"
        >
          {submitting === 'deny' ? <Loader2 className="size-3 animate-spin" /> : copy.reject}
          {submitting !== 'deny' && <span className="text-[0.625rem] opacity-55">Esc</span>}
        </Button>

        {hasCommand && (
          <Button
            aria-expanded={showCommand}
            className="h-6 gap-1 rounded-md px-1.5 text-xs font-normal text-(--ui-text-tertiary) hover:text-foreground"
            onClick={() => setShowCommand(value => !value)}
            size="xs"
            variant="ghost"
          >
            {copy.command}
            <ChevronDown className={cn('size-3 transition-transform', showCommand && 'rotate-180')} />
          </Button>
        )}
      </div>

      <CollapsibleMotion open={showCommand && hasCommand}>
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-chat-surface-background) px-2.5 py-1.5 font-mono text-xs leading-snug text-foreground">
          {request.command.trim()}
        </pre>
      </CollapsibleMotion>

      <Dialog onOpenChange={setConfirmAlways} open={confirmAlways}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{copy.alwaysTitle}</DialogTitle>
            <DialogDescription>{copy.alwaysDescription(request.description)}</DialogDescription>
          </DialogHeader>

          {request.command.trim() && (
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-chat-surface-background) px-2.5 py-1.5 font-mono text-xs leading-snug text-foreground">
              {request.command.trim()}
            </pre>
          )}

          <DialogFooter>
            <Button onClick={() => setConfirmAlways(false)} size="sm" variant="ghost">
              {t.common.cancel}
            </Button>
            <Button
              onClick={() => {
                setConfirmAlways(false)
                void respond('always')
              }}
              size="sm"
              variant="destructive"
            >
              {copy.alwaysAllow}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
