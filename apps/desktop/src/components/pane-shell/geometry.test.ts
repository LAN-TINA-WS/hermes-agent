import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  beginLayoutTransition,
  beginSashDrag,
  endLayoutTransition,
  endSashDrag,
  isLayoutTransitioning,
  subscribeLayoutTransitionEnd,
  subscribeLayoutTransitionStart
} from './geometry'

afterEach(() => {
  while (isLayoutTransitioning()) {
    endLayoutTransition()
    endSashDrag()
  }
})

describe('pane-shell layout transition subscriptions', () => {
  it('brackets nested layout transitions and sash drags with single start and end notifications', () => {
    const onStart = vi.fn()
    const onEnd = vi.fn()

    const unsubStart = subscribeLayoutTransitionStart(onStart)
    const unsubEnd = subscribeLayoutTransitionEnd(onEnd)

    expect(isLayoutTransitioning()).toBe(false)

    beginLayoutTransition()
    expect(isLayoutTransitioning()).toBe(true)
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onEnd).not.toHaveBeenCalled()

    // Overlapping transition / sash drag must not double-fire start or prematurely fire end.
    beginSashDrag()
    expect(onStart).toHaveBeenCalledTimes(1)

    endLayoutTransition()
    expect(isLayoutTransitioning()).toBe(true)
    expect(onEnd).not.toHaveBeenCalled()

    endSashDrag()
    expect(isLayoutTransitioning()).toBe(false)
    expect(onEnd).toHaveBeenCalledTimes(1)

    unsubStart()
    unsubEnd()

    beginLayoutTransition()
    endLayoutTransition()
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenCalledTimes(1)
  })
})
