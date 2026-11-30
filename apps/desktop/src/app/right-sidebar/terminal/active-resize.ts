import { isLayoutTransitioning, subscribeLayoutTransitionEnd } from '@/components/pane-shell/geometry'

interface ActiveTerminalResizeOptions {
  fitOnActivate?: boolean
  onActivate: () => void
  onFit: () => void
}

/**
 * Observe one visible xterm host.
 *
 * Inactive terminals never call this helper, so their preserved DOM/PTY stays
 * mounted without paying for ResizeObserver delivery or FitAddon work. The
 * first frame owns activation and ignores the observer's initial delivery;
 * later resize bursts are coalesced to one fit per animation frame (and
 * deferred until a pane slide transition finishes so xterm never flickers
 * or floods the PTY with SIGWINCH mid-animation).
 */
export function observeActiveTerminalResize(
  host: HTMLElement,
  { fitOnActivate = true, onActivate, onFit }: ActiveTerminalResizeOptions
): () => void {
  let activated = false
  let frame = 0
  let initialResizeDelivered = false
  let deferredDuringTransition = false
  let pendingFit = fitOnActivate
  let stopped = false

  const scheduleFit = () => {
    if (stopped) {
      return
    }

    if (!activated) {
      pendingFit = true

      return
    }

    if (frame !== 0) {
      return
    }

    frame = window.requestAnimationFrame(() => {
      frame = 0

      if (!stopped) {
        onFit()
      }
    })
  }

  const unsubscribeTransition = subscribeLayoutTransitionEnd(() => {
    if (deferredDuringTransition && !stopped) {
      deferredDuringTransition = false
      scheduleFit()
    }
  })

  const observer = new ResizeObserver(() => {
    // ResizeObserver's initial delivery is asynchronous in browsers and may
    // arrive before OR after the activation rAF. Activation already fits the
    // current box, so absorb that first delivery in either ordering.
    if (!initialResizeDelivered) {
      initialResizeDelivered = true

      return
    }

    if (isLayoutTransitioning()) {
      deferredDuringTransition = true

      return
    }

    scheduleFit()
  })

  observer.observe(host)

  frame = window.requestAnimationFrame(() => {
    frame = 0

    if (stopped) {
      return
    }

    activated = true

    if (pendingFit) {
      pendingFit = false

      if (isLayoutTransitioning()) {
        deferredDuringTransition = true
      } else {
        onFit()
      }
    }

    onActivate()
  })

  return () => {
    stopped = true
    unsubscribeTransition()
    observer.disconnect()

    if (frame !== 0) {
      window.cancelAnimationFrame(frame)
      frame = 0
    }
  }
}
