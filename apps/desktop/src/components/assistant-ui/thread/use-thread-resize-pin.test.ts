// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import type { StickToBottomState } from 'use-stick-to-bottom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { beginLayoutTransition, endLayoutTransition, isLayoutTransitioning } from '@/components/pane-shell/geometry'
import { THREAD_SCROLL_BOTTOM, type ThreadScrollState } from '@/store/thread-scroll'

import {
  resizeShouldPinBottom,
  shouldAbsorbViewportGrowClamp,
  useThreadResizePin
} from './use-thread-resize-pin'

class FakeResizeObserver {
  static instances = new Set<FakeResizeObserver>()
  readonly targets = new Set<Element>()

  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.add(this)
  }

  observe(target: Element) {
    this.targets.add(target)
  }

  unobserve(target: Element) {
    this.targets.delete(target)
  }

  disconnect() {
    this.targets.clear()
    FakeResizeObserver.instances.delete(this)
  }

  trigger() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

function makeFakeViewport(initial: {
  clientHeight: number
  clientWidth: number
  scrollHeight: number
  scrollTop: number
}) {
  const el = document.createElement('div')
  const state = { ...initial }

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

describe('useThreadResizePin horizontal width reflow & layout transitions', () => {
  beforeEach(() => {
    FakeResizeObserver.instances.clear()
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  })

  afterEach(() => {
    while (isLayoutTransitioning()) {
      endLayoutTransition()
    }

    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('pins idle threads parked at bottom when horizontal narrowing wraps lines taller, and leaves scrolled-up readers alone', () => {
    const { el } = makeFakeViewport({ clientHeight: 800, clientWidth: 960, scrollHeight: 4000, scrollTop: 3200 })

    expect(
      resizeShouldPinBottom(
        el,
        { clearanceHeight: 120, clientHeight: 800, clientWidth: 960, contentWidth: 768, scrollHeight: 4000 },
        { clearanceHeight: 120, clientHeight: 800, clientWidth: 620, contentWidth: 572, scrollHeight: 5000 },
        { isSelecting: () => false, running: false, settledLive: true }
      )
    ).toBe(true)

    // Scrolled-up reader must NOT be yanked back to bottom.
    el.scrollTop = 1500
    expect(
      resizeShouldPinBottom(
        el,
        { clearanceHeight: 120, clientHeight: 800, clientWidth: 960, contentWidth: 768, scrollHeight: 4000 },
        { clearanceHeight: 120, clientHeight: 800, clientWidth: 620, contentWidth: 572, scrollHeight: 5000 },
        { isSelecting: () => false, running: false, settledLive: true }
      )
    ).toBe(false)
  })

  it('absorbs downward scrollTop clamp when widening the chat pane shrinks scrollHeight while parked at bottom', () => {
    const { el } = makeFakeViewport({ clientHeight: 800, clientWidth: 1220, scrollHeight: 3800, scrollTop: 3000 })
    const stickState = { isAtBottom: true } as StickToBottomState

    expect(
      shouldAbsorbViewportGrowClamp(
        el,
        { clearanceHeight: 120, clientHeight: 800, clientWidth: 960, contentWidth: 768, scrollHeight: 4000 },
        { clearanceHeight: 120, clientHeight: 800, clientWidth: 1220, contentWidth: 768, scrollHeight: 3800 },
        {
          isSelecting: () => false,
          liveScrollState: THREAD_SCROLL_BOTTOM,
          settledLive: true,
          stickState
        }
      )
    ).toBe(true)
  })

  it('stays pinned to bottom across sidebar close (widening) then open/preview narrow (wrapping) and heals escapedFromLock on transition end', () => {
    const viewport = makeFakeViewport({ clientHeight: 800, clientWidth: 960, scrollHeight: 4000, scrollTop: 3200 })
    const content = document.createElement('div')
    let contentWidth = 768
    Object.defineProperty(content, 'clientWidth', { configurable: true, get: () => contentWidth })

    const stickState = {
      escapedFromLock: false,
      ignoreScrollToTop: undefined,
      isAtBottom: true,
      lastScrollTop: 3200,
      resizeDifference: 0
    } as unknown as StickToBottomState

    const liveScrollStateRef = { current: THREAD_SCROLL_BOTTOM as ThreadScrollState }
    const loadSettledRef = { current: true }
    const isRunningRef = { current: false }
    const clearanceRef = { current: null }

    const { unmount } = renderHook(() =>
      useThreadResizePin({
        clearanceRef,
        isHistorical: false,
        isRunningRef,
        isSelecting: () => false,
        liveScrollStateRef,
        loadSettledRef,
        paneVisible: true,
        stick: {
          contentRef: { current: content } as never,
          scrollRef: { current: viewport.el } as never,
          state: stickState
        }
      })
    )

    // Step 1: right sidebar closes -> chat widens, scrollHeight shrinks, browser clamps scrollTop.
    beginLayoutTransition()
    viewport.state.clientWidth = 1220
    viewport.state.scrollHeight = 3800
    viewport.state.scrollTop = 3000

    for (const ro of FakeResizeObserver.instances) {
      ro.trigger()
    }

    expect(stickState.ignoreScrollToTop).toBe(3000)
    expect(stickState.escapedFromLock).toBe(false)

    // Simulate a late escapedFromLock flag getting healed when the transition settles.
    stickState.escapedFromLock = true
    endLayoutTransition()
    expect(stickState.escapedFromLock).toBe(false)

    // Step 2: preview opens -> chat narrows, lines wrap and scrollHeight jumps +1200px while idle.
    viewport.state.clientWidth = 620
    contentWidth = 572
    viewport.state.scrollHeight = 5000

    for (const ro of FakeResizeObserver.instances) {
      ro.trigger()
    }

    expect(viewport.state.scrollTop).toBe(4200)
    expect(stickState.escapedFromLock).toBe(false)

    unmount()
  })
})
