import { useCallback, useRef } from 'react'

/**
 * One-shot enter animation via the Web Animations API.
 *
 * Returns a callback ref. The animation fires exactly once when the element
 * first attaches to the DOM and never replays for an already-mounted node —
 * this is deliberate. CSS-transition + `@starting-style` is fragile here
 * because:
 *   - Streaming deltas constantly invalidate ancestor state, which can
 *     re-trigger transitions on unrelated descendants.
 *   - `@starting-style` only covers DOM insertion / first-match, but any
 *     style restart during the message lifecycle replays the transition.
 *   - Some Chromium versions reset transitions when an attribute on an
 *     ancestor toggles, even if the descendant's properties never change.
 *
 * `el.animate(...)` runs against the element directly and is independent of
 * CSS rule churn — it plays once, finishes, and is done. If the element
 * unmounts and re-mounts, the callback ref runs again and replays it
 * (correct behaviour).
 *
 * `enabled` is captured at mount-time only — flipping it later doesn't
 * suddenly play the animation on existing nodes.
 */
const playedAnimationKeys = new Set<string>()
const MAX_TRACKED_KEYS = 2048

function hasPlayedAnimation(key: string): boolean {
  if (!playedAnimationKeys.has(key)) {
    return false
  }

  // Refresh LRU recency in O(1) using Set insertion order.
  playedAnimationKeys.delete(key)
  playedAnimationKeys.add(key)

  return true
}

function rememberPlayedAnimation(key: string): void {
  if (playedAnimationKeys.has(key)) {
    playedAnimationKeys.delete(key)
  } else if (playedAnimationKeys.size >= MAX_TRACKED_KEYS) {
    const oldest = playedAnimationKeys.values().next().value

    if (oldest !== undefined) {
      playedAnimationKeys.delete(oldest)
    }
  }

  playedAnimationKeys.add(key)
}

function scheduleMicrotask(cb: () => void): void {
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(cb)

    return
  }

  void Promise.resolve().then(cb)
}

export function useEnterAnimation(enabled: boolean, animationKey?: string): (el: HTMLElement | null) => void {
  const enabledRef = useRef(enabled)
  const keyRef = useRef(animationKey)

  enabledRef.current = enabled
  keyRef.current = animationKey

  return useCallback((el: HTMLElement | null) => {
    if (!el || !enabledRef.current || typeof window === 'undefined') {
      return
    }

    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return
    }

    const key = keyRef.current

    if (key && hasPlayedAnimation(key)) {
      return
    }

    el.animate(
      [
        { opacity: 0, transform: 'translateY(0.375rem)' },
        // No `opacity` on the way out, deliberately. A filled animation holds
        // its final value in the animation origin of the cascade, which
        // outranks the stylesheet for as long as the element lives — naming 1
        // here permanently pinned full opacity onto everything the sheet dims.
        // Transcript scaffolding is dimmed that way, so a tool row or thinking
        // header kept whichever opacity it happened to mount with: full if it
        // animated in during the turn, faded if it was rehydrated or remounted
        // past its one-shot key. Adjacent identical rows disagreed, and hover
        // couldn't lift the pinned ones. Left neutral, opacity rises to
        // whatever CSS says it should be and answers hover afterwards.
        { transform: 'translateY(0)' }
      ],
      { duration: 180, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'backwards' }
    )

    if (key) {
      // In React StrictMode the first mount can be immediately torn down.
      // Only persist "played" once the element survives to the microtask tick.
      scheduleMicrotask(() => {
        if (el.isConnected) {
          rememberPlayedAnimation(key)
        }
      })
    }
  }, [])
}
