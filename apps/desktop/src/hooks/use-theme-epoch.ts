import { useEffect, useState } from 'react'

// Theme repaints (themes/context.tsx) toggle `.dark` + rewrite inline custom
// props/data-hermes-* on <html>. Canvas/probe consumers that rasterize the
// *computed* color-mix()/oklch tokens must re-resolve AFTER the paint — useTheme()
// can't, since a child's effect runs before the provider's applyTheme.
//
// `applyTheme()` calls `notifyThemeRepaint()` once its DOM writes finish, and
// the MutationObserver watches only theme class/data-hermes-* attributes (NEVER
// `style`) so arbitrary inline style updates on <html> (font size, layout vars,
// scroll locks) never wake every chart/canvas/terminal.
const ATTRS = ['class', 'data-hermes-mode', 'data-hermes-theme']
const listeners = new Set<() => void>()
let observer: MutationObserver | null = null

/** Called by `applyTheme()` after painting theme tokens onto `:root`. */
export function notifyThemeRepaint(): void {
  // Drain attribute mutations produced by the exact `applyTheme()` call that
  // just ran so the MutationObserver doesn't fire a duplicate notification.
  observer?.takeRecords()
  listeners.forEach(l => l())
}

/** Subscribe to theme repaints imperatively (ref/canvas, no re-render). */
export function onThemeRepaint(fn: () => void): () => void {
  if (!observer && typeof document !== 'undefined') {
    observer = new MutationObserver(() => listeners.forEach(l => l()))
    observer.observe(document.documentElement, { attributeFilter: ATTRS, attributes: true })
  }

  listeners.add(fn)

  return () => {
    listeners.delete(fn)

    if (listeners.size === 0 && observer) {
      observer.disconnect()
      observer = null
    }
  }
}

/** A counter that ticks on every theme repaint — depend on it to re-resolve colors. */
export function useThemeEpoch(): number {
  const [epoch, setEpoch] = useState(0)

  useEffect(() => onThemeRepaint(() => setEpoch(e => e + 1)), [])

  return epoch
}
