import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react'

import {
  isLayoutTransitioning,
  subscribeLayoutTransitionEnd,
  subscribeLayoutTransitionStart
} from '@/components/pane-shell/geometry'
import { $collapsedTreeSides, $hiddenTreePanes, $layoutTree } from '@/components/pane-shell/tree/store'
import { markRightPanePerf } from '@/debug/right-pane-events'
import { createRendererLoopPauseController } from '@/lib/renderer-loop-pause'
import { $paneStates } from '@/store/panes'

import { $terminalTakeover } from '../store'

import { ensureTerminal } from './terminals'
import { TerminalWorkspace } from './workspace'

/**
 * One xterm Terminal mounted at the layout root and CSS-overlayed onto
 * whichever `<TerminalSlot />` is active. Moving the host DOM detaches xterm's
 * WebGL renderer (it observes its own attachment) and resets the screen, so
 * the host stays put and we chase the slot's bounding rect with position:fixed.
 */

const $slot = atom<HTMLElement | null>(null)

const SLOT_CLASS = 'relative flex min-h-0 min-w-0 flex-1 flex-col'

export function TerminalSlot({ className = SLOT_CLASS }: { className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const el = ref.current

    if (!el) {
      return
    }

    $slot.set(el)

    return () => {
      if ($slot.get() === el) {
        $slot.set(null)
      }
    }
  }, [])

  return <div className={className} data-terminal-slot="" ref={ref} />
}

interface PersistentTerminalProps {
  onAddSelectionToChat: (text: string, label?: string) => void
}

interface OverlayGeometry {
  top: number
  left: number
  width: number
  height: number
  clipTop: number
  clipRight: number
  clipBottom: number
  clipLeft: number
  opacity: number
  visible: boolean
  interactive: boolean
}

const HIDDEN_GEOMETRY: OverlayGeometry = {
  top: 0,
  left: 0,
  width: 0,
  height: 0,
  clipTop: 0,
  clipRight: 0,
  clipBottom: 0,
  clipLeft: 0,
  opacity: 0,
  visible: false,
  interactive: false
}

const OVERFLOW_CLIPS = new Set(['auto', 'clip', 'hidden', 'scroll'])

const OVERLAY_BASE_STYLE: CSSProperties = {
  position: 'fixed',
  display: 'flex',
  flexDirection: 'column',
  zIndex: 4,
  // Match the live skin surface so the header strip (transparent) and body
  // read as one cohesive pane instead of revealing a near-black slab behind.
  backgroundColor: 'var(--ui-terminal-surface-background)',
  contain: 'layout size paint'
}

const sameGeometry = (a: OverlayGeometry | null, b: OverlayGeometry) =>
  !!a &&
  a.top === b.top &&
  a.left === b.left &&
  a.width === b.width &&
  a.height === b.height &&
  a.clipTop === b.clipTop &&
  a.clipRight === b.clipRight &&
  a.clipBottom === b.clipBottom &&
  a.clipLeft === b.clipLeft &&
  a.opacity === b.opacity &&
  a.visible === b.visible &&
  a.interactive === b.interactive

function hiddenPreservingSize(lastSize: { width: number; height: number }): OverlayGeometry {
  return {
    ...HIDDEN_GEOMETRY,
    width: lastSize.width,
    height: lastSize.height
  }
}

function measureSlotGeometry(
  slot: HTMLElement,
  lastSize: { width: number; height: number }
): OverlayGeometry {
  if (!slot.isConnected || Boolean(slot.closest('[data-pane-hidden], [aria-hidden="true"]'))) {
    return hiddenPreservingSize(lastSize)
  }

  const slotStyle = window.getComputedStyle(slot)

  if (slotStyle.display === 'none' || slotStyle.visibility === 'hidden') {
    return hiddenPreservingSize(lastSize)
  }

  const slotOpacityRaw = Number.parseFloat(slotStyle.opacity)
  let opacity = Number.isFinite(slotOpacityRaw) ? Math.min(1, Math.max(0, slotOpacityRaw)) : 1

  const raw = slot.getBoundingClientRect()

  if (raw.width <= 0 || raw.height <= 0) {
    return hiddenPreservingSize(lastSize)
  }

  // floor top/left + ceil right/bottom: overlay always covers the slot's
  // full pixel footprint, so half-pixel rects can't leak page bg through.
  const top = Math.floor(raw.top)
  const left = Math.floor(raw.left)
  const right = Math.ceil(raw.right)
  const bottom = Math.ceil(raw.bottom)
  const width = right - left
  const height = bottom - top

  if (width <= 0 || height <= 0) {
    return hiddenPreservingSize(lastSize)
  }

  let clipTop = Number.NEGATIVE_INFINITY
  let clipLeft = Number.NEGATIVE_INFINITY
  let clipRight = Number.POSITIVE_INFINITY
  let clipBottom = Number.POSITIVE_INFINITY

  // Intersect against every clipping ancestor — crucially collapsing/expanding
  // `[data-pane-anim]` split wrappers, which lock inner content width via
  // `--pane-anim-size` and clip with `overflow: hidden` + animated `opacity`.
  // Stop before `document.body` / `document.documentElement` so we only walk
  // layout containers inside the app root.
  for (
    let node: HTMLElement | null = slot.parentElement;
    node && node !== document.body && node !== document.documentElement;
    node = node.parentElement
  ) {
    const cs = window.getComputedStyle(node)

    if (cs.display === 'none') {
      return hiddenPreservingSize(lastSize)
    }

    const nodeOpacity = Number.parseFloat(cs.opacity)

    if (Number.isFinite(nodeOpacity) && nodeOpacity < 1) {
      opacity *= Math.max(0, nodeOpacity)
    }

    const clipsX = OVERFLOW_CLIPS.has(cs.overflowX) || OVERFLOW_CLIPS.has(cs.overflow)
    const clipsY = OVERFLOW_CLIPS.has(cs.overflowY) || OVERFLOW_CLIPS.has(cs.overflow)

    if (clipsX || clipsY) {
      const ar = node.getBoundingClientRect()

      if (clipsX) {
        if (ar.right <= ar.left) {
          return { ...HIDDEN_GEOMETRY, top, left, width, height }
        }

        clipLeft = Math.max(clipLeft, ar.left)
        clipRight = Math.min(clipRight, ar.right)
      }

      if (clipsY) {
        if (ar.bottom <= ar.top) {
          return { ...HIDDEN_GEOMETRY, top, left, width, height }
        }

        clipTop = Math.max(clipTop, ar.top)
        clipBottom = Math.min(clipBottom, ar.bottom)
      }
    }
  }

  const roundedOpacity = Math.round(opacity * 1000) / 1000
  const visibleLeft = Math.max(raw.left, clipLeft)
  const visibleTop = Math.max(raw.top, clipTop)
  const visibleRight = Math.min(raw.right, clipRight)
  const visibleBottom = Math.min(raw.bottom, clipBottom)

  if (roundedOpacity <= 0.005 || visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
    return { ...HIDDEN_GEOMETRY, top, left, width, height }
  }

  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight

  if (
    viewportWidth > 0 &&
    viewportHeight > 0 &&
    (visibleRight <= 0 || visibleLeft >= viewportWidth || visibleBottom <= 0 || visibleTop >= viewportHeight)
  ) {
    return { ...HIDDEN_GEOMETRY, top, left, width, height }
  }

  // Only emit clip insets when an ancestor actually crops the slot beyond
  // subpixel tolerance (zero clip-path overhead at rest even at fractional zoom),
  // and round inward so not even half a pixel bleeds outside a collapsing pane.
  const clipTopInset = clipTop > raw.top + 0.01 ? Math.max(0, Math.ceil(clipTop) - top) : 0
  const clipRightInset = clipRight < raw.right - 0.01 ? Math.max(0, right - Math.floor(clipRight)) : 0
  const clipBottomInset = clipBottom < raw.bottom - 0.01 ? Math.max(0, bottom - Math.floor(clipBottom)) : 0
  const clipLeftInset = clipLeft > raw.left + 0.01 ? Math.max(0, Math.ceil(clipLeft) - left) : 0

  if (clipLeftInset + clipRightInset >= width || clipTopInset + clipBottomInset >= height) {
    return { ...HIDDEN_GEOMETRY, top, left, width, height }
  }

  return {
    top,
    left,
    width,
    height,
    clipTop: clipTopInset,
    clipRight: clipRightInset,
    clipBottom: clipBottomInset,
    clipLeft: clipLeftInset,
    opacity: roundedOpacity >= 0.999 ? 1 : roundedOpacity,
    visible: true,
    interactive: slotStyle.pointerEvents !== 'none'
  }
}

function applyOverlayGeometry(el: HTMLElement, geom: OverlayGeometry) {
  el.style.top = `${geom.top}px`
  el.style.left = `${geom.left}px`
  el.style.width = `${geom.width}px`
  el.style.height = `${geom.height}px`

  const hasClip = geom.clipTop > 0 || geom.clipRight > 0 || geom.clipBottom > 0 || geom.clipLeft > 0

  el.style.clipPath =
    geom.visible && hasClip
      ? `inset(${geom.clipTop}px ${geom.clipRight}px ${geom.clipBottom}px ${geom.clipLeft}px)`
      : ''

  if (!geom.visible) {
    el.style.opacity = '0'
    el.style.visibility = 'hidden'
    el.style.pointerEvents = 'none'
    el.setAttribute('aria-hidden', 'true')
  } else {
    el.style.opacity = geom.opacity >= 0.999 ? '' : String(geom.opacity)
    el.style.visibility = 'visible'
    el.style.pointerEvents = geom.interactive ? 'auto' : 'none'
    el.setAttribute('aria-hidden', 'false')
  }
}

export function PersistentTerminal({ onAddSelectionToChat }: PersistentTerminalProps) {
  const slot = useStore($slot)
  const terminalTakeover = useStore($terminalTakeover)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const lastSizeRef = useRef({ width: 0, height: 0 })
  const [ready, setReady] = useState(false)

  // VS Code parity: once the pane has ever been opened, keep the terminals
  // mounted — and their shells alive — even while hidden. Hiding the pane just
  // collapses the slot, so the overlay below goes invisible; nothing is torn
  // down. Only an explicit per-tab close kills a PTY. Re-opening re-ensures one
  // terminal exists (covers having closed the last tab).
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    if (terminalTakeover && ready) {
      setMounted(true)
      ensureTerminal()
    }
  }, [terminalTakeover, ready])

  useLayoutEffect(() => {
    const overlay = overlayRef.current

    if (!overlay) {
      return
    }

    if (!slot) {
      applyOverlayGeometry(overlay, hiddenPreservingSize(lastSizeRef.current))

      return
    }

    let prev: OverlayGeometry | null = null
    let frame = 0
    let stopped = false
    let pendingReason = 'initial'
    let pauseController: ReturnType<typeof createRendererLoopPauseController> | null = null

    const rendererPaused = () => pauseController?.isPaused() ?? document.visibilityState === 'hidden'

    const cancelFrame = () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
    }

    const measure = (reason: string): boolean => {
      if (rendererPaused()) {
        return false
      }

      markRightPanePerf('terminal-measure', reason)

      const next = measureSlotGeometry(slot, lastSizeRef.current)

      if (next.visible && next.width > 0 && next.height > 0) {
        lastSizeRef.current = { width: next.width, height: next.height }
      }

      if (!sameGeometry(prev, next)) {
        prev = next
        applyOverlayGeometry(overlay, next)

        if (next.visible && next.width > 0 && next.height > 0) {
          setReady(true)
        }

        return true
      }

      return false
    }

    const scheduleMeasure = (reason = 'unknown') => {
      if (stopped || rendererPaused() || frame !== 0) {
        return
      }

      pendingReason = reason
      frame = window.requestAnimationFrame(() => {
        frame = 0
        const reason = pendingReason
        const changed = measure(reason)

        if (changed || isLayoutTransitioning()) {
          scheduleMeasure(isLayoutTransitioning() ? 'transition-frame' : 'settle')
        }
      })
    }

    const handleVisibilityChange = () => {
      if (rendererPaused()) {
        cancelFrame()

        return
      }

      scheduleMeasure('visibility')
    }

    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            scheduleMeasure('resize-observer')
          })

    const positionObserver =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            scheduleMeasure('ancestor-mutation')
          })

    pauseController = createRendererLoopPauseController(handleVisibilityChange)

    if (rendererPaused()) {
      applyOverlayGeometry(overlay, hiddenPreservingSize(lastSizeRef.current))
    } else if (measure('initial') || isLayoutTransitioning()) {
      scheduleMeasure(isLayoutTransitioning() ? 'transition-frame' : 'settle')
    }

    observer?.observe(slot)

    const handleScroll = () => scheduleMeasure('scroll')
    const scrollTargets: Array<HTMLElement | Window> = [window]
    window.addEventListener('scroll', handleScroll)

    // Observe ONLY the slot and its enclosing pane/group/split-child wrappers
    // (never walking up to document.body / <html>, and without childList or
    // subtree). Observing document.body woke this tracker on every Radix
    // tooltip/popover portal mount across the entire app.
    const mutationTargets = new Set<HTMLElement>([slot])
    const paneContainer = slot.closest<HTMLElement>('[data-pane-id], [data-tree-group]')

    if (paneContainer && paneContainer !== document.body && paneContainer !== document.documentElement) {
      mutationTargets.add(paneContainer)
    } else if (
      slot.parentElement &&
      slot.parentElement !== document.body &&
      slot.parentElement !== document.documentElement
    ) {
      mutationTargets.add(slot.parentElement)
    }

    for (
      let node: HTMLElement | null = slot.parentElement;
      node && node !== document.body && node !== document.documentElement;
      node = node.parentElement
    ) {
      if (node.hasAttribute('data-split-child-id') || node.hasAttribute('data-tree-group')) {
        mutationTargets.add(node)
      }
    }

    for (const target of mutationTargets) {
      positionObserver?.observe(target, {
        attributeFilter: [
          'class',
          'style',
          'hidden',
          'aria-hidden',
          'data-state',
          'data-pane-hidden',
          'data-pane-anim'
        ],
        attributes: true,
        childList: false,
        subtree: false
      })
    }

    for (
      let node: HTMLElement | null = slot;
      node && node !== document.body && node !== document.documentElement;
      node = node.parentElement
    ) {
      // Scroll does not bubble. Listen only on the slot's own ancestor chain,
      // so a transcript/file-tree/xterm viewport scroll elsewhere cannot wake
      // terminal positioning.
      node.addEventListener('scroll', handleScroll)
      scrollTargets.push(node)
    }

    // Nested layout-tree, side-collapse, hidden-pane, pane-state, and
    // transition start/end authorities can move or clip the slot without
    // changing its own size (e.g. `[data-pane-anim]` locks inner width via
    // `--pane-anim-size` while shrinking the wrapper). Subscribe to them
    // directly instead of observing document.body / ancestor subtrees.
    const unsubscribeLayout = $layoutTree.listen(() => scheduleMeasure('layout-tree'))
    const unsubscribePanes = $paneStates.listen(() => scheduleMeasure('pane-state'))
    const unsubscribeCollapsedSides = $collapsedTreeSides.listen(() => scheduleMeasure('collapsed-sides'))
    const unsubscribeHiddenPanes = $hiddenTreePanes.listen(() => scheduleMeasure('hidden-panes'))
    const unsubscribeLayoutStart = subscribeLayoutTransitionStart(() => scheduleMeasure('layout-transition-start'))
    const unsubscribeLayoutEnd = subscribeLayoutTransitionEnd(() => scheduleMeasure('layout-settle'))

    const handleResize = () => scheduleMeasure('window-resize')

    window.addEventListener('resize', handleResize)

    return () => {
      stopped = true
      cancelFrame()
      observer?.disconnect()
      positionObserver?.disconnect()
      unsubscribeLayout()
      unsubscribePanes()
      unsubscribeCollapsedSides()
      unsubscribeHiddenPanes()
      unsubscribeLayoutStart()
      unsubscribeLayoutEnd()
      window.removeEventListener('resize', handleResize)
      scrollTargets.forEach(target => target.removeEventListener('scroll', handleScroll))
      pauseController?.dispose()
    }
  }, [slot])

  // Defer the FIRST mount until the pane is open and the slot has real dims —
  // booting xterm/node-pty at 0×0 starts the shell at 80×24 and spawns a visible
  // conhost on Windows. After that `mounted` latches: shells persist while hidden.
  return (
    <div data-persistent-terminal="" ref={overlayRef} style={OVERLAY_BASE_STYLE}>
      {mounted && <TerminalWorkspace onAddSelectionToChat={onAddSelectionToChat} />}
    </div>
  )
}
