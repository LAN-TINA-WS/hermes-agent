import type { StickToBottomState } from 'use-stick-to-bottom'

import {
  isLayoutTransitioning,
  subscribeLayoutTransitionEnd,
  subscribeLayoutTransitionStart
} from '@/components/pane-shell/geometry'

// Distance from the true bottom (in px) still treated as "physically at bottom".
// Covers use-stick-to-bottom's `scrollHeight - 1 - clientHeight` target plus
// fractional DPI / device-pixel rounding.
export const BOTTOM_PIN_TOLERANCE_PX = 4

// Matches use-stick-to-bottom's STICK_TO_BOTTOM_OFFSET_PX so scrolling back
// down near the bottom re-arms pinning in lockstep with the hook.
export const RE_PIN_SCROLL_DOWN_PX = 70

// Brief post-resize window so delayed browser scroll events and
// use-stick-to-bottom's `setTimeout(..., 1)` handleScroll closure cannot
// misclassify a layout-driven scrollTop clamp as an upward user scroll.
export const RESIZE_GUARD_MS = 120

// Delay before verifying stick-to-bottom's internal lock survived its
// asynchronous `setTimeout(..., 1)` handleScroll check.
export const SETTLE_RECHECK_MS = 24

export type StickToBottomPinState = Pick<
  StickToBottomState,
  'escapedFromLock' | 'ignoreScrollToTop' | 'isAtBottom' | 'lastScrollTop' | 'targetScrollTop'
>

export interface ViewportResizePinAdapter {
  isAtBottom: () => boolean
  isEditing: () => boolean
  isLoadSettled: () => boolean
  now?: () => number
  scrollToBottom: () => void
  state: StickToBottomPinState
}

export interface ViewportResizePin {
  attachContent: (node: HTMLElement | null) => void
  attachScroll: (node: HTMLElement | null) => void
  connectTransitions: () => () => void
  isPinned: () => boolean
  markPinned: () => void
  markUnpinned: () => void
  syncStickState: (hookIsAtBottom: boolean) => void
}

export function distanceFromBottom(el: Pick<HTMLElement, 'clientHeight' | 'scrollHeight' | 'scrollTop'>): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
}

export function bottomScrollTop(el: Pick<HTMLElement, 'clientHeight' | 'scrollHeight'>): number {
  if (el.scrollHeight <= el.clientHeight) {
    return 0
  }

  // Match use-stick-to-bottom's `targetScrollTop` (`scrollHeight - 1 - clientHeight`)
  // so its ResizeObserver never sees `scrollTop > targetScrollTop` and steps
  // scrollTop back down by 1px (which can race with DPI quantization).
  return Math.max(0, el.scrollHeight - 1 - el.clientHeight)
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }

  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  )
}

function isScrollUpKey(event: KeyboardEvent): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || isEditableTarget(event.target)) {
    return false
  }

  return (
    event.key === 'ArrowUp' ||
    event.key === 'PageUp' ||
    event.key === 'Home' ||
    (event.key === ' ' && event.shiftKey)
  )
}

/**
 * Keeps a bottom-pinned chat thread glued to the bottom across pane/sidebar
 * toggles, preview splits, sash drags, and viewport/content width reflows.
 *
 * Why use-stick-to-bottom alone loses the lock during sidebar toggles:
 * 1. When the chat pane widens (sidebar close), wrapped lines unwrap and
 *    `scrollHeight` shrinks. The browser clamps `scrollTop` downward and emits
 *    a `scroll` event. On any subsequent animation frame where width changes
 *    without a height change, use-stick-to-bottom's content ResizeObserver sets
 *    `state.resizeDifference = 0`, letting `handleScroll`'s `setTimeout(..., 1)`
 *    treat the clamped `scrollTop < lastScrollTop` as an upward user scroll and
 *    silently set `escapedFromLock = true; isAtBottom = false`.
 * 2. Because `isNearBottom` stays true while wide, the poisoned lock stays
 *    invisible until the pane later narrows (sidebar/preview open), causing
 *    `scrollHeight` to jump by hundreds of pixels while `scrollToBottom`
 *    refuses to follow (`!state.isAtBottom`).
 * 3. use-stick-to-bottom does not observe the scroll viewport's own width or
 *    height, and defers resize follow to a later rAF rather than pinning before
 *    paint.
 *
 * This controller tracks whether the user has intentionally scrolled away from
 * the bottom vs. whether a viewport/content resize or pane layout transition is
 * happening, synchronously snaps `scrollTop` before paint while pinned, and
 * heals any falsely poisoned stick-to-bottom lock after its async timer drains.
 */
export function createViewportResizePin(adapter: ViewportResizePinAdapter): ViewportResizePin {
  const now = adapter.now ?? (() => performance.now())

  let pinned = true
  let scrollEl: HTMLElement | null = null
  let contentEl: HTMLElement | null = null
  let lastViewportWidth = 0
  let lastViewportHeight = 0
  let lastContentWidth = 0
  let lastScrollTop = 0
  let lastScrollHeight = 0
  let wasHidden = false
  let resizeGuardUntil = 0
  let recheckTimer: number | null = null
  let transitionRaf: number | null = null
  let observer: ResizeObserver | null = null

  const clearRecheckTimer = () => {
    if (recheckTimer !== null) {
      window.clearTimeout(recheckTimer)
      recheckTimer = null
    }
  }

  const stopTransitionLoop = () => {
    if (transitionRaf !== null) {
      window.cancelAnimationFrame(transitionRaf)
      transitionRaf = null
    }
  }

  const armResizeGuard = () => {
    resizeGuardUntil = Math.max(resizeGuardUntil, now() + RESIZE_GUARD_MS)
  }

  const isResizeGuardActive = () => isLayoutTransitioning() || now() < resizeGuardUntil

  const recordGeometry = () => {
    if (!scrollEl || scrollEl.clientWidth === 0 || scrollEl.clientHeight === 0) {
      return
    }

    lastViewportWidth = scrollEl.clientWidth
    lastViewportHeight = scrollEl.clientHeight
    lastScrollTop = scrollEl.scrollTop
    lastScrollHeight = scrollEl.scrollHeight

    if (contentEl && contentEl.clientWidth > 0) {
      lastContentWidth = contentEl.clientWidth
    }
  }

  const canAutoPin = (): boolean =>
    pinned &&
    Boolean(scrollEl) &&
    scrollEl!.clientWidth > 0 &&
    scrollEl!.clientHeight > 0 &&
    adapter.isLoadSettled() &&
    !adapter.isEditing()

  const pinNow = () => {
    if (!canAutoPin() || !scrollEl) {
      return
    }

    const target = bottomScrollTop(scrollEl)

    if (Math.abs(scrollEl.scrollTop - target) > 0.5) {
      scrollEl.scrollTop = target
    }

    const actual = scrollEl.scrollTop
    lastScrollTop = actual
    lastScrollHeight = scrollEl.scrollHeight
    adapter.state.ignoreScrollToTop = actual
    adapter.state.lastScrollTop = actual
    adapter.state.escapedFromLock = false

    if (!adapter.state.isAtBottom || !adapter.isAtBottom()) {
      adapter.scrollToBottom()
    }
  }

  const scheduleRecheck = () => {
    clearRecheckTimer()

    if (!pinned || typeof window === 'undefined') {
      return
    }

    recheckTimer = window.setTimeout(() => {
      recheckTimer = null

      if (!canAutoPin() || !scrollEl) {
        return
      }

      if (distanceFromBottom(scrollEl) > BOTTOM_PIN_TOLERANCE_PX || !adapter.state.isAtBottom || !adapter.isAtBottom()) {
        pinNow()
      } else {
        adapter.state.escapedFromLock = false
      }
    }, SETTLE_RECHECK_MS)
  }

  const startTransitionLoop = () => {
    if (transitionRaf !== null || !canAutoPin() || typeof window === 'undefined') {
      return
    }

    const step = () => {
      transitionRaf = null

      if (!canAutoPin() || !scrollEl) {
        return
      }

      const widthChanged = scrollEl.clientWidth !== lastViewportWidth
      const heightChanged = scrollEl.clientHeight !== lastViewportHeight
      const contentWidthChanged = Boolean(contentEl && contentEl.clientWidth > 0 && contentEl.clientWidth !== lastContentWidth)
      const scrollHeightChanged = scrollEl.scrollHeight !== lastScrollHeight

      if (widthChanged || heightChanged || contentWidthChanged || scrollHeightChanged) {
        recordGeometry()
        pinNow()
      } else if (distanceFromBottom(scrollEl) > BOTTOM_PIN_TOLERANCE_PX) {
        pinNow()
      }

      if (isLayoutTransitioning()) {
        transitionRaf = window.requestAnimationFrame(step)
      }
    }

    transitionRaf = window.requestAnimationFrame(step)
  }

  const handleResize = () => {
    if (!scrollEl) {
      return
    }

    const currentWidth = scrollEl.clientWidth
    const currentClientHeight = scrollEl.clientHeight

    // A background keep-alive tab hides via `display: none` (0x0) and resets
    // scrollTop to 0. Ignore the hidden phase and re-pin when it reveals.
    if (currentWidth === 0 || currentClientHeight === 0) {
      wasHidden = true

      return
    }

    const currentContentWidth = contentEl?.clientWidth ?? lastContentWidth
    const revealed = wasHidden
    wasHidden = false

    const firstMeasure = lastViewportWidth === 0 && lastViewportHeight === 0
    const viewportChanged = !firstMeasure && (currentWidth !== lastViewportWidth || currentClientHeight !== lastViewportHeight)
    const contentWidthChanged =
      lastContentWidth > 0 && currentContentWidth > 0 && currentContentWidth !== lastContentWidth
    const heightChangedDuringResize =
      !firstMeasure && scrollEl.scrollHeight !== lastScrollHeight && isResizeGuardActive()

    lastViewportWidth = currentWidth
    lastViewportHeight = currentClientHeight

    if (currentContentWidth > 0) {
      lastContentWidth = currentContentWidth
    }

    if (revealed || viewportChanged || contentWidthChanged || heightChangedDuringResize) {
      armResizeGuard()

      if (canAutoPin()) {
        pinNow()
        scheduleRecheck()
      } else {
        lastScrollTop = scrollEl.scrollTop
        lastScrollHeight = scrollEl.scrollHeight
      }

      return
    }

    lastScrollTop = scrollEl.scrollTop
    lastScrollHeight = scrollEl.scrollHeight
  }

  const onWheel = (event: WheelEvent) => {
    if (!scrollEl || event.deltaY >= 0 || scrollEl.scrollHeight <= scrollEl.clientHeight) {
      return
    }

    pinned = false
    stopTransitionLoop()
    clearRecheckTimer()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (!scrollEl || !isScrollUpKey(event) || scrollEl.scrollHeight <= scrollEl.clientHeight) {
      return
    }

    pinned = false
    stopTransitionLoop()
    clearRecheckTimer()
  }

  const onScroll = () => {
    if (!scrollEl) {
      return
    }

    if (!adapter.isLoadSettled() || adapter.isEditing()) {
      lastScrollTop = scrollEl.scrollTop
      lastScrollHeight = scrollEl.scrollHeight

      return
    }

    if (scrollEl.clientWidth === 0 || scrollEl.clientHeight === 0) {
      wasHidden = true

      return
    }

    const currentTop = scrollEl.scrollTop
    const currentHeight = scrollEl.scrollHeight
    const currentWidth = scrollEl.clientWidth
    const currentClientHeight = scrollEl.clientHeight
    const currentContentWidth = contentEl?.clientWidth ?? lastContentWidth
    const dist = distanceFromBottom(scrollEl)

    const geometryChanged =
      (lastViewportWidth > 0 && currentWidth !== lastViewportWidth) ||
      (lastViewportHeight > 0 && currentClientHeight !== lastViewportHeight) ||
      (lastContentWidth > 0 && currentContentWidth > 0 && currentContentWidth !== lastContentWidth) ||
      (lastScrollHeight > 0 && currentHeight < lastScrollHeight)

    const resizing = geometryChanged || isResizeGuardActive()

    if (geometryChanged) {
      lastViewportWidth = currentWidth
      lastViewportHeight = currentClientHeight

      if (currentContentWidth > 0) {
        lastContentWidth = currentContentWidth
      }

      armResizeGuard()
    }

    if (pinned) {
      if (resizing || dist <= BOTTOM_PIN_TOLERANCE_PX) {
        lastScrollTop = currentTop
        lastScrollHeight = currentHeight

        if (resizing) {
          scheduleRecheck()
        }

        return
      }

      // Non-resize upward scroll away from bottom (scrollbar thumb drag, touch
      // scroll, timeline jump) genuinely escapes the pin.
      if (currentTop < lastScrollTop - 1) {
        pinned = false
        stopTransitionLoop()
        clearRecheckTimer()
      }
    } else if (!resizing && currentTop > lastScrollTop + 1 && dist <= RE_PIN_SCROLL_DOWN_PX) {
      pinned = true
    }

    lastScrollTop = currentTop
    lastScrollHeight = currentHeight
  }

  const ensureObserver = (): ResizeObserver | null => {
    if (observer || typeof ResizeObserver === 'undefined') {
      return observer
    }

    observer = new ResizeObserver(() => handleResize())

    return observer
  }

  const detachObserverIfIdle = () => {
    if (!scrollEl && !contentEl && observer) {
      observer.disconnect()
      observer = null
    }
  }

  return {
    attachScroll(node) {
      if (scrollEl === node) {
        return
      }

      if (scrollEl) {
        scrollEl.removeEventListener('scroll', onScroll)
        scrollEl.removeEventListener('wheel', onWheel)
        scrollEl.removeEventListener('keydown', onKeyDown)
        observer?.unobserve(scrollEl)
      }

      scrollEl = node

      if (scrollEl) {
        scrollEl.addEventListener('scroll', onScroll, { passive: true })
        scrollEl.addEventListener('wheel', onWheel, { passive: true })
        scrollEl.addEventListener('keydown', onKeyDown, { passive: true })
        ensureObserver()?.observe(scrollEl)
        recordGeometry()
      } else {
        stopTransitionLoop()
        clearRecheckTimer()
        detachObserverIfIdle()
      }
    },

    attachContent(node) {
      if (contentEl === node) {
        return
      }

      if (contentEl) {
        observer?.unobserve(contentEl)
      }

      contentEl = node

      if (contentEl) {
        ensureObserver()?.observe(contentEl)

        if (contentEl.clientWidth > 0) {
          lastContentWidth = contentEl.clientWidth
        }
      } else {
        detachObserverIfIdle()
      }
    },

    connectTransitions() {
      const offStart = subscribeLayoutTransitionStart(() => {
        armResizeGuard()

        if (canAutoPin()) {
          startTransitionLoop()
        }
      })

      const offEnd = subscribeLayoutTransitionEnd(() => {
        stopTransitionLoop()
        armResizeGuard()

        if (canAutoPin()) {
          pinNow()
          scheduleRecheck()
        }
      })

      if (isLayoutTransitioning()) {
        armResizeGuard()

        if (canAutoPin()) {
          startTransitionLoop()
        }
      }

      return () => {
        offStart()
        offEnd()
        stopTransitionLoop()
        clearRecheckTimer()
      }
    },

    isPinned() {
      return pinned
    },

    markPinned() {
      pinned = true
      recordGeometry()
    },

    markUnpinned() {
      pinned = false
      stopTransitionLoop()
      clearRecheckTimer()
    },

    syncStickState(hookIsAtBottom) {
      if (!scrollEl || !adapter.isLoadSettled() || adapter.isEditing()) {
        return
      }

      if (!hookIsAtBottom && pinned && isResizeGuardActive()) {
        pinNow()
        scheduleRecheck()

        return
      }

      if (
        hookIsAtBottom &&
        !pinned &&
        !isResizeGuardActive() &&
        adapter.state.isAtBottom &&
        !adapter.state.escapedFromLock &&
        distanceFromBottom(scrollEl) <= BOTTOM_PIN_TOLERANCE_PX
      ) {
        pinned = true
      }
    }
  }
}
