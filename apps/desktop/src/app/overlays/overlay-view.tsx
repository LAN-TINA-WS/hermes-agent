import { type CSSProperties, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'

import { TITLEBAR_HEIGHT } from '@/app/shell/titlebar'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { ESCAPE_PRIORITY, isTopEscapeLayer, pushEscapeLayer } from '@/lib/escape-layers'
import { triggerHaptic } from '@/lib/haptics'
import { motionMs } from '@/lib/motion'
import { cn } from '@/lib/utils'

// Shared top clearance for overlay content that sits *beside* the floating
// close button (which is absolute at `0.1875rem + titlebar/2`, -translate-y-1/2,
// so it costs no layout space): a Panel's header and the split layout's left
// sidebar links. They ride up next to the X on the same line across every
// overlay (settings, system, agents, cron, …) — change it here, not per-surface.
// Main content sits *under* the X (top-right) and keeps its own taller pad.
export const OVERLAY_TOP_CLEARANCE = 'pt-[calc(var(--titlebar-height)/2-0.4375rem)]'

interface OverlayViewProps {
  children: ReactNode
  onClose: () => void
  closeLabel?: string
  contentClassName?: string
  headerContent?: ReactNode
  rootClassName?: string
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    el => el.getAttribute('aria-hidden') !== 'true' && !el.closest('[inert],[aria-hidden="true"],.hidden')
  )
}

export function OverlayView({
  children,
  onClose,
  closeLabel,
  contentClassName,
  headerContent,
  rootClassName
}: OverlayViewProps) {
  const { t } = useI18n()
  const resolvedCloseLabel = closeLabel ?? t.common.close
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const closeTimerRef = useRef<number | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Move focus inside the dialog on mount (unless a child input already claimed
  // focus) and restore focus to the previously active element on unmount.
  useEffect(() => {
    const dialog = dialogRef.current
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null

    if (dialog && (!document.activeElement || !dialog.contains(document.activeElement))) {
      dialog.focus({ preventScroll: true })
    }

    return () => {
      if (
        previousFocus &&
        previousFocus.isConnected &&
        (!document.activeElement || document.activeElement === document.body || dialog?.contains(document.activeElement))
      ) {
        previousFocus.focus({ preventScroll: true })
      }
    }
  }, [])

  const closeOverlay = useCallback(() => {
    if (closingRef.current) {
      return
    }

    triggerHaptic('close')
    const exitMs = motionMs(135)

    if (exitMs <= 0) {
      onCloseRef.current()

      return
    }

    closingRef.current = true
    setClosing(true)
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      onCloseRef.current()
    }, exitMs)
  }, [])

  // eslint-disable-next-line no-restricted-syntax -- timer handle cleanup on unmount
  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
    }
  }, [])

  // Esc dismisses every OverlayView-based overlay. Nested Radix dialogs
  // stop propagation themselves, so opening (e.g.) the model picker inside
  // Settings still closes the picker first instead of the underlying overlay.
  useEffect(() => {
    if (closing) {
      return undefined
    }

    const releaseLayer = pushEscapeLayer(ESCAPE_PRIORITY.overlay)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return
      }

      if (event.key === 'Tab' && isTopEscapeLayer(ESCAPE_PRIORITY.overlay)) {
        const dialog = dialogRef.current

        if (!dialog) {
          return
        }

        const active = document.activeElement

        if (
          active &&
          active !== document.body &&
          !dialog.contains(active) &&
          active.closest('[role="dialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')
        ) {
          return
        }

        const focusables = getFocusableElements(dialog)

        if (focusables.length === 0) {
          event.preventDefault()
          dialog.focus({ preventScroll: true })

          return
        }

        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!

        if (event.shiftKey) {
          if (!active || !dialog.contains(active) || active === dialog || active === first) {
            event.preventDefault()
            last.focus({ preventScroll: true })
          }
        } else if (!active || !dialog.contains(active) || active === last) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }

        return
      }

      if (event.key !== 'Escape' || event.defaultPrevented || !isTopEscapeLayer(ESCAPE_PRIORITY.overlay)) {
        return
      }

      event.preventDefault()
      closeOverlay()
    }

    window.addEventListener('keydown', onKeyDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      releaseLayer()
    }
  }, [closeOverlay, closing])

  return (
    <div
      className={cn(
        'hermes-overlay-backdrop fixed inset-0 z-50 bg-black/28',
        // Equidistant inset on every side. The top value is driven by the
        // titlebar height so the card clears the OS traffic-lights vertically;
        // since the card top already sits below them, the left needs no extra
        // inset — keeping all sides equal so the card is ~full-width at any size.
        'p-[calc(var(--titlebar-height)+0.625rem)]',
        'sm:p-[calc(var(--titlebar-height)+0.875rem)]',
        closing && 'pointer-events-none'
      )}
      data-native-motion="overlay"
      // Every OverlayView-based overlay (settings, command-center, agents, cron,
      // profiles, star map, …) covers the chat while the composer stays mounted
      // beneath it. This marker tells `composerFocusBlockedBySurface` to stand
      // the global type-to-focus / soft `/` / Enter down, so keystrokes don't
      // leak into the hidden composer (and the overlay's own bare-key shortcuts,
      // e.g. star map's Space, keep working).
      data-overlay-surface=""
      data-state={closing ? 'closed' : 'open'}
      onClick={event => {
        if (event.target === event.currentTarget) {
          closeOverlay()
        }
      }}
      role="presentation"
      // Window-level chrome: overlays always clear the real titlebar. The
      // contrib shell zeroes --titlebar-height for CONTENT areas (panes sit
      // below its in-flow title bar), and CSS vars inherit through the DOM —
      // so a fixed overlay mounted inside a zone would read 0 and bleed to
      // the edges. Re-pin the real height at the overlay root.
      style={{ '--titlebar-height': `${TITLEBAR_HEIGHT}px` } as CSSProperties}
    >
      <div
        aria-label={resolvedCloseLabel}
        aria-modal="true"
        className={cn(
          'hermes-overlay-card relative flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-(--ui-stroke-secondary) bg-(--ui-chat-surface-background) shadow-md outline-none',
          rootClassName
        )}
        data-state={closing ? 'closed' : 'open'}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        {/* Keep the Win32 drag strip at z-0 below interactive header/sidebar
            controls (z-20/z-30 with explicit no-drag) so WM_NCHITTEST never
            hijacks clicks over controls while empty header areas remain draggable. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 z-0 h-[calc(var(--titlebar-height)+0.1875rem)] [-webkit-app-region:drag]"
        />
        {headerContent && (
          <div className="pointer-events-auto absolute left-1/2 top-[calc(0.5rem+var(--titlebar-height)/2)] z-20 -translate-x-1/2 -translate-y-1/2 [-webkit-app-region:no-drag]">
            {headerContent}
          </div>
        )}
        <Tip label={resolvedCloseLabel}>
          <Button
            aria-label={resolvedCloseLabel}
            className="pointer-events-auto absolute right-3 top-[calc(0.1875rem+var(--titlebar-height)/2)] z-30 -translate-y-1/2 text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground [-webkit-app-region:no-drag]"
            onClick={closeOverlay}
            size="icon-titlebar"
            variant="ghost"
          >
            <Codicon name="close" size="1rem" />
          </Button>
        </Tip>

        {/* No top padding here: the split-layout columns own their own
            titlebar clearance so their backgrounds run flush to the card top
            (otherwise the card surface shows as a gap above the sidebar). */}
        <div className={cn('min-h-0 flex flex-1 flex-col', contentClassName)}>{children}</div>
      </div>
    </div>
  )
}
