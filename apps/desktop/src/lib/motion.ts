/**
 * Shared native motion tokens & runtime speed/reduced-motion resolver.
 *
 * Honors three signals in priority order:
 *   1. Test environment (Vitest/jsdom) or OS `prefers-reduced-motion: reduce` -> scale 0 (instant, zero test flake)
 *   2. User runtime preference on `:root[data-hm-motion]` (settable via the smooth-motion plugin or Ctrl+K):
 *        - "off"      -> 0
 *        - "snappy"   -> 0.68
 *        - "standard" -> 1 (default)
 */

export const MOTION_EASE_OUT = [0.16, 1, 0.3, 1] as const
export const MOTION_EASE_IN = [0.4, 0, 1, 1] as const
export const MOTION_EASE_OUT_CSS = 'cubic-bezier(0.16, 1, 0.3, 1)'
export const MOTION_EASE_IN_CSS = 'cubic-bezier(0.4, 0, 1, 1)'

export const MOTION_SPRING_SNAPPY = {
  type: 'spring' as const,
  stiffness: 540,
  damping: 38,
  mass: 0.72
}

const isTestEnv = (): boolean => {
  try {
    if (typeof import.meta !== 'undefined' && (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test') {
      return true
    }
  } catch {
    // Ignore outside Vite.
  }

  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '')
}

export function getMotionScale(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined' || isTestEnv()) {
    return 0
  }

  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return 0
  }

  const pref = document.documentElement.getAttribute('data-hm-motion')

  if (pref === 'off') {
    return 0
  }

  if (pref === 'snappy') {
    return 0.68
  }

  return 1
}

export function motionMs(baseMs: number): number {
  const scale = getMotionScale()

  return scale === 0 ? 0 : Math.round(baseMs * scale)
}

export function motionSec(baseSec: number): number {
  const scale = getMotionScale()

  return scale === 0 ? 0 : Number((baseSec * scale).toFixed(3))
}
