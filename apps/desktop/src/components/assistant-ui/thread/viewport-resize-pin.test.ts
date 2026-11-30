import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  beginLayoutTransition,
  beginSashDrag,
  endLayoutTransition,
  endSashDrag
} from '@/components/pane-shell/geometry'

import {
  bottomScrollTop,
  createViewportResizePin,
  SETTLE_RECHECK_MS,
  type StickToBottomPinState
} from './viewport-resize-pin'

interface FakeViewportBox {
  clientHeight: number
  clientWidth: number
  scrollHeight: number
  scrollTop: number
}

const activeObservers = new Set<FakeResizeObserver>()

class FakeResizeObserver {
  readonly targets = new Set<Element>()

  constructor(private readonly callback: ResizeObserverCallback) {
    activeObservers.add(this)
  }

  observe(target: Element) {
    this.targets.add(target)
  }

  unobserve(target: Element) {
    this.targets.delete(target)
  }

  disconnect() {
    this.targets.clear()
    activeObservers.delete(this)
  }

  trigger(target: Element) {
    if (!this.targets.has(target)) {
      return
    }

    this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
}

function fireResize(target: Element) {
  for (const observer of [...activeObservers]) {
    observer.trigger(target)
  }
}

function makeViewport(initial: FakeViewportBox) {
  const el = document.createElement('div')
  const state: FakeViewportBox = { ...initial }

  Object.defineProperties(el, {
    clientHeight: { configurable: true, get: () => state.clientHeight },
    clientWidth: { configurable: true, get: () => state.clientWidth },
    scrollHeight: { configurable: true, get: () => state.scrollHeight },
    scrollTop: {
      configurable: true,
      get: () => state.scrollTop,
      set: (value: number) => {
        const max = Math.max(0, state.scrollHeight - state.clientHeight)
        state.scrollTop = Math.max(0, Math.min(max, value))
      }
    }
  })

  return { el, state }
}

function makeContent(initialWidth: number) {
  const el = document.createElement('div')
  let width = initialWidth

  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    get: () => width
  })

  return {
    el,
    setWidth(next: number) {
      width = next
    }
  }
}

function setupPin(initial: FakeViewportBox, contentWidth = 768) {
  const viewport = makeViewport(initial)
  const content = makeContent(contentWidth)
  let currentNow = 1000
  let hookAtBottom = true
  let editing = false
  let settled = true

  const stickState: StickToBottomPinState = {
    escapedFromLock: false,
    ignoreScrollToTop: undefined,
    isAtBottom: true,
    lastScrollTop: initial.scrollTop,
    get targetScrollTop() {
      return Math.max(0, viewport.state.scrollHeight - 1 - viewport.state.clientHeight)
    }
  }

  const scrollToBottom = vi.fn(() => {
    stickState.isAtBottom = true
    hookAtBottom = true
    viewport.el.scrollTop = bottomScrollTop(viewport.el)
  })

  const pin = createViewportResizePin({
    isAtBottom: () => hookAtBottom,
    isEditing: () => editing,
    isLoadSettled: () => settled,
    now: () => currentNow,
    scrollToBottom,
    state: stickState
  })

  pin.attachScroll(viewport.el)
  pin.attachContent(content.el)
  const disconnectTransitions = pin.connectTransitions()

  return {
    advanceNow(ms: number) {
      currentNow += ms
    },
    content,
    dispose() {
      disconnectTransitions()
      pin.attachContent(null)
      pin.attachScroll(null)
    },
    pin,
    scrollToBottom,
    setEditing(next: boolean) {
      editing = next
    },
    setHookAtBottom(next: boolean) {
      hookAtBottom = next
    },
    setSettled(next: boolean) {
      settled = next
    },
    stickState,
    viewport
  }
}

describe('createViewportResizePin', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    activeObservers.clear()
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('stays pinned to bottom across right-sidebar close (height shrink) then open/preview narrow (height jump)', () => {
    // Reproduces Video 1 (v1_b 9.60s -> 10.60s):
    // 1. User is at the bottom of a long conversation.
    // 2. Right sidebar closes -> chat widens -> scrollHeight shrinks -> browser clamps
    //    scrollTop downward -> use-stick-to-bottom's handleScroll falsely poisons
    //    escapedFromLock=true / isAtBottom=false.
    // 3. Right sidebar + preview open -> chat narrows below --composer-width -> text
    //    wraps and scrollHeight jumps +1200px.
    const ctx = setupPin({ clientHeight: 800, clientWidth: 960, scrollHeight: 4000, scrollTop: 3199 }, 768)

    // Step 1: right sidebar closes (animated layout transition) -> chat widens & shortens.
    beginLayoutTransition()
    ctx.viewport.state.clientWidth = 1220
    ctx.viewport.state.scrollHeight = 3800
    // Browser clamps scrollTop down from 3199 -> 3000 and fires a scroll event.
    ctx.viewport.state.scrollTop = 3000
    ctx.viewport.el.dispatchEvent(new Event('scroll'))
    fireResize(ctx.viewport.el)

    // Simulate use-stick-to-bottom's async setTimeout(..., 1) misclassifying the
    // clamped scrollTop as an upward scroll after a width-only RO clobbered resizeDifference.
    ctx.stickState.escapedFromLock = true
    ctx.stickState.isAtBottom = false

    endLayoutTransition()
    vi.advanceTimersByTime(SETTLE_RECHECK_MS + 5)

    // Lock was healed after transition settled.
    expect(ctx.pin.isPinned()).toBe(true)
    expect(ctx.stickState.escapedFromLock).toBe(false)
    expect(ctx.stickState.isAtBottom).toBe(true)

    // Step 2: preview opens alongside right sidebar (instant split, narrowing chat below 768px).
    // Even if stickState was poisoned right beforehand, pinNow still snaps before paint.
    ctx.stickState.escapedFromLock = true
    ctx.stickState.isAtBottom = false
    ctx.setHookAtBottom(false)

    ctx.viewport.state.clientWidth = 620
    ctx.content.setWidth(572)
    ctx.viewport.state.scrollHeight = 5000
    fireResize(ctx.viewport.el)

    // Synchronously snapped to the new bottom (5000 - 1 - 800 = 4199) without jumping up!
    expect(ctx.viewport.state.scrollTop).toBe(4199)
    expect(ctx.pin.isPinned()).toBe(true)
    expect(ctx.stickState.escapedFromLock).toBe(false)
    expect(ctx.stickState.isAtBottom).toBe(true)
    expect(ctx.scrollToBottom).toHaveBeenCalled()

    ctx.dispose()
  })

  it('stays pinned during sash drag narrowing even if stick-to-bottom reports escaped', () => {
    const ctx = setupPin({ clientHeight: 700, clientWidth: 900, scrollHeight: 3000, scrollTop: 2299 }, 768)

    beginSashDrag()
    ctx.stickState.isAtBottom = false
    ctx.stickState.escapedFromLock = true
    ctx.setHookAtBottom(false)

    ctx.viewport.state.clientWidth = 560
    ctx.content.setWidth(512)
    ctx.viewport.state.scrollHeight = 3900
    fireResize(ctx.viewport.el)

    expect(ctx.viewport.state.scrollTop).toBe(3199)
    expect(ctx.pin.isPinned()).toBe(true)
    expect(ctx.stickState.isAtBottom).toBe(true)

    endSashDrag()
    vi.advanceTimersByTime(SETTLE_RECHECK_MS + 5)
    expect(ctx.viewport.state.scrollTop).toBe(3199)

    ctx.dispose()
  })

  it('does NOT yank back to bottom when the user deliberately scrolled up before toggling the sidebar', () => {
    const ctx = setupPin({ clientHeight: 800, clientWidth: 1000, scrollHeight: 4000, scrollTop: 3199 }, 768)

    // User wheels upward to read older messages.
    ctx.viewport.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
    ctx.viewport.state.scrollTop = 1800
    ctx.viewport.el.dispatchEvent(new Event('scroll'))
    ctx.stickState.isAtBottom = false
    ctx.stickState.escapedFromLock = true
    ctx.setHookAtBottom(false)

    expect(ctx.pin.isPinned()).toBe(false)

    // Toggling the right sidebar narrows the chat and increases scrollHeight.
    beginLayoutTransition()
    ctx.viewport.state.clientWidth = 620
    ctx.content.setWidth(572)
    ctx.viewport.state.scrollHeight = 5200
    fireResize(ctx.viewport.el)
    endLayoutTransition()
    vi.advanceTimersByTime(SETTLE_RECHECK_MS + 5)

    // Must remain where the user was reading — never jump to bottom.
    expect(ctx.viewport.state.scrollTop).toBe(1800)
    expect(ctx.pin.isPinned()).toBe(false)
    expect(ctx.scrollToBottom).not.toHaveBeenCalled()

    ctx.dispose()
  })

  it('immediately un-pins on upward scrollbar drag or timeline jump and re-pins when scrolling back to bottom', () => {
    const ctx = setupPin({ clientHeight: 800, clientWidth: 1000, scrollHeight: 4000, scrollTop: 3199 }, 768)

    // Non-resize upward scroll (e.g. timeline click or scrollbar thumb drag).
    ctx.advanceNow(500)
    ctx.viewport.state.scrollTop = 1200
    ctx.viewport.el.dispatchEvent(new Event('scroll'))
    expect(ctx.pin.isPinned()).toBe(false)

    // User scrolls back down within RE_PIN_SCROLL_DOWN_PX of the bottom.
    ctx.viewport.state.scrollTop = 3180
    ctx.viewport.el.dispatchEvent(new Event('scroll'))
    expect(ctx.pin.isPinned()).toBe(true)

    // Subsequent resize keeps the viewport pinned to the new bottom.
    ctx.viewport.state.clientWidth = 600
    ctx.content.setWidth(552)
    ctx.viewport.state.scrollHeight = 4800
    fireResize(ctx.viewport.el)
    expect(ctx.viewport.state.scrollTop).toBe(3999)

    ctx.dispose()
  })

  it('lets upward wheel escape immediately even during an active layout transition', () => {
    const ctx = setupPin({ clientHeight: 800, clientWidth: 1000, scrollHeight: 4000, scrollTop: 3199 }, 768)

    beginLayoutTransition()
    ctx.viewport.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 }))
    expect(ctx.pin.isPinned()).toBe(false)

    ctx.viewport.state.scrollTop = 2500
    ctx.viewport.state.clientWidth = 650
    ctx.viewport.state.scrollHeight = 4600
    fireResize(ctx.viewport.el)
    endLayoutTransition()

    expect(ctx.viewport.state.scrollTop).toBe(2500)
    expect(ctx.scrollToBottom).not.toHaveBeenCalled()

    ctx.dispose()
  })

  it('never auto-pins during inline message edit', () => {
    const ctx = setupPin({ clientHeight: 800, clientWidth: 1000, scrollHeight: 4000, scrollTop: 3199 }, 768)

    ctx.setEditing(true)
    ctx.pin.markUnpinned()
    ctx.viewport.state.scrollTop = 2600
    ctx.viewport.state.clientWidth = 700
    ctx.viewport.state.scrollHeight = 4500
    fireResize(ctx.viewport.el)

    expect(ctx.viewport.state.scrollTop).toBe(2600)
    expect(ctx.scrollToBottom).not.toHaveBeenCalled()

    ctx.dispose()
  })

  it('preserves pinned state across keep-alive tab hide (0x0) and re-pins on reveal', () => {
    const ctx = setupPin({ clientHeight: 800, clientWidth: 1000, scrollHeight: 4000, scrollTop: 3199 }, 768)

    // Keep-alive tab hides via display:none -> 0x0 and scrollTop resets to 0.
    ctx.viewport.state.clientWidth = 0
    ctx.viewport.state.clientHeight = 0
    ctx.viewport.state.scrollTop = 0
    ctx.viewport.el.dispatchEvent(new Event('scroll'))
    fireResize(ctx.viewport.el)
    expect(ctx.pin.isPinned()).toBe(true)

    // Tab reveals later at a narrower width (sidebar toggled while inactive).
    ctx.viewport.state.clientWidth = 640
    ctx.viewport.state.clientHeight = 800
    ctx.viewport.state.scrollHeight = 4700
    fireResize(ctx.viewport.el)

    expect(ctx.viewport.state.scrollTop).toBe(3899)
    expect(ctx.pin.isPinned()).toBe(true)

    ctx.dispose()
  })
})
