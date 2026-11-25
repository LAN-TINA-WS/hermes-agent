import { AnimatePresence, motion } from 'framer-motion'
import type { ReactNode } from 'react'

import { MOTION_EASE_OUT, motionSec } from '@/lib/motion'

interface CollapsibleMotionProps {
  /** Also animate when initially mounted with `open={true}` (e.g. an inline banner). */
  animateInitial?: boolean
  children: ReactNode
  className?: string
  /** Keep `overflow: hidden` even when settled open (for scroll-clamped bodies). */
  clipWhenOpen?: boolean
  /** Escape hatch to stay instant (e.g. virtualized or very large lists). */
  disabled?: boolean
  /** Base duration in seconds at `standard` speed (scaled by `data-hm-motion`). */
  durationSec?: number
  open: boolean
}

/**
 * Bidirectional height + opacity disclosure transition synced with `data-hm-motion`.
 *
 * - Zero overhead and synchronous unmount when motion is disabled (Vitest/jsdom,
 *   `prefers-reduced-motion: reduce`, `data-hm-motion="off"`, or `disabled`).
 * - Uses `AnimatePresence initial={false}` by default so sections that start open
 *   on initial mount or session switch never flash or replay an entrance animation.
 * - Restores `overflow: visible` via `transitionEnd` once expanded so focus rings,
 *   shadows, and drag handles inside the region are never clipped at rest.
 */
export function CollapsibleMotion({
  animateInitial = false,
  children,
  className,
  clipWhenOpen = false,
  disabled = false,
  durationSec = 0.175,
  open
}: CollapsibleMotionProps) {
  const duration = disabled ? 0 : motionSec(durationSec)

  if (duration === 0) {
    if (!open) {
      return null
    }

    return className ? <div className={className}>{children}</div> : <>{children}</>
  }

  return (
    <AnimatePresence initial={animateInitial}>
      {open ? (
        <motion.div
          animate={{
            height: 'auto',
            opacity: 1,
            transitionEnd: { overflow: clipWhenOpen ? 'hidden' : 'visible' }
          }}
          className={className}
          data-native-motion="collapse"
          exit={{ height: 0, opacity: 0, overflow: 'hidden' }}
          initial={{ height: 0, opacity: 0, overflow: 'hidden' }}
          transition={{
            height: { duration, ease: MOTION_EASE_OUT },
            opacity: { duration: Number((duration * 0.85).toFixed(3)), ease: 'easeOut' }
          }}
        >
          {children}
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
