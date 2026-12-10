import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { type CSSProperties, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'

import {
  isLayoutTransitioning,
  subscribeLayoutTransitionEnd,
  subscribeLayoutTransitionStart
} from '@/components/pane-shell/geometry'
import { isElementInHiddenPane, PANE_HIDDEN_ATTR } from '@/components/pane-shell/pane-visibility'
import { $collapsedTreeSides, $hiddenTreePanes, $layoutTree } from '@/components/pane-shell/tree/store'
import { markRightPanePerf } from '@/debug/right-pane-events'
import { browserUiScale } from '@/lib/browser-zoom'
import { lazyView } from '@/lib/lazy-view'
import { createRendererLoopPauseController } from '@/lib/renderer-loop-pause'
import { $paneStates } from '@/store/panes'

import { $terminalTakeover } from '../store'

import { ensureTerminal } from './terminals'

// lazyView renders the preloaded component in the same commit and drops a
// failed warm-up, so the open after a download problem fetches again.
const TerminalWorkspaceView = lazyView(async () => (await import('./workspace')).TerminalWorkspace)

/** Fetch the workspace chunk once the window is idle after boot. It stays out of the startup
 *  bundle, and a first reveal after this has run mounts xterm in its own commit instead of
 *  suspending on the chunk. */
export function scheduleTerminalWorkspacePreload(): void {
  // A failed warm-up is retried by the open itself.
  const run = () => void TerminalWorkspaceView.preload().catch(() => {})

  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 5000 })
  } else {
    window.setTimeout(run, 2000)
  }
}

/**
 * One xterm Terminal mounted at the layout root and CSS-overlayed onto
 * whichever `<TerminalSlot />` is active. Moving the host DOM detaches xterm's
 * WebGL renderer (it observes its own attachment) and resets the screen, so
 * the host stays put and we chase the slot's bounding rect + ancestor clip
 * bounds with position:fixed.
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
  if (!slot.isConnected || isElementInHiddenPane(slot) || Boolean(slot.closest('[aria-hidden="true"]'))) {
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

  const scale = browserUiScale(slot, raw)
  // floor top/left + ceil right/bottom in layout (CSS) px: overlay always
  // covers the slot's full pixel footprint without double-scaling under
  // Webapp CSS zoom. A tiny epsilon absorbs IEEE-754 division jitter
  // (e.g. 110 / 1.1 = 99.99999999999999) while keeping half-pixel coverage.
  const eps = 1e-4
  const rawTop = raw.top / scale
  const rawLeft = raw.left / scale
  const rawRight = raw.right / scale
  const rawBottom = raw.bottom / scale
  const top = Math.floor(rawTop + eps)
  const left = Math.floor(rawLeft + eps)
  const right = Math.ceil(rawRight - eps)
  const bottom = Math.ceil(rawBottom - eps)
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)

  if (width <= 0 || height <= 0) {
    return hiddenPreservingSize(lastSize)
  }

  let clipTop = Number.NEGATIVE_INFINITY
  let clipLeft = Number.NEGATIVE_INFINITY
  let clipRight = Number.POSITIVE_INFINITY
  let clipBottom = Number.POSITIVE_INFINITY
  let rawClipTop = Number.NEGATIVE_INFINITY
  let rawClipLeft = Number.NEGATIVE_INFINITY
  let rawClipRight = Number.POSITIVE_INFINITY
  let rawClipBottom = Number.POSITIVE_INFINITY

  // Intersect against every clipping ancestor — crucially collapsing/expanding
  // split wrappers, which lock inner content width and clip with
  // `overflow: hidden` + animated `opacity`. Stop before `document.body` /
  // `document.documentElement` so we only walk layout containers inside the app.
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

        rawClipLeft = Math.max(rawClipLeft, ar.left)
        rawClipRight = Math.min(rawClipRight, ar.right)
        clipLeft = Math.max(clipLeft, ar.left / scale)
        clipRight = Math.min(clipRight, ar.right / scale)
      }

      if (clipsY) {
        if (ar.bottom <= ar.top) {
          return { ...HIDDEN_GEOMETRY, top, left, width, height }
        }

        rawClipTop = Math.max(rawClipTop, ar.top)
        rawClipBottom = Math.min(rawClipBottom, ar.bottom)
        clipTop = Math.max(clipTop, ar.top / scale)
        clipBottom = Math.min(clipBottom, ar.bottom / scale)
      }
    }
  }

  const roundedOpacity = Math.round(opacity * 1000) / 1000
  const visibleLeft = Math.max(rawLeft, clipLeft)
  const visibleTop = Math.max(rawTop, clipTop)
  const visibleRight = Math.min(rawRight, clipRight)
  const visibleBottom = Math.min(rawBottom, clipBottom)

  if (roundedOpacity <= 0.005 || visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
    return { ...HIDDEN_GEOMETRY, top, left, width, height }
  }

  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const rawVisibleLeft = Math.max(raw.left, rawClipLeft)
  const rawVisibleTop = Math.max(raw.top, rawClipTop)
  const rawVisibleRight = Math.min(raw.right, rawClipRight)
  const rawVisibleBottom = Math.min(raw.bottom, rawClipBottom)

  if (
    viewportWidth > 0 &&
    viewportHeight > 0 &&
    (rawVisibleRight <= 0 || rawVisibleLeft >= viewportWidth || rawVisibleBottom <= 0 || rawVisibleTop >= viewportHeight)
  ) {
    return { ...HIDDEN_GEOMETRY, top, left, width, height }
  }

  // Only emit clip insets when an ancestor actually crops the slot beyond
  // subpixel tolerance (zero clip-path overhead at rest even at fractional zoom),
  // and round inward so not even half a pixel bleeds outside a collapsing pane.
  const clipTopInset = clipTop > rawTop + 0.01 ? Math.max(0, Math.ceil(clipTop - eps) - top) : 0
  const clipRightInset = clipRight < rawRight - 0.01 ? Math.max(0, right - Math.floor(clipRight + eps)) : 0
  const clipBottomInset = clipBottom < rawBottom - 0.01 ? Math.max(0, bottom - Math.floor(clipBottom + eps)) : 0
  const clipLeftInset = clipLeft > rawLeft + 0.01 ? Math.max(0, Math.ceil(clipLeft - eps) - left) : 0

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
    // Electron may keep xterm's WebGL canvas visually composited after an
    // ancestor becomes visibility:hidden. Opacity clears that compositor layer
    // while preserving the mounted DOM, terminal dimensions, and live PTY.
    el.style.opacity = '0'
    el.style.visibility = 'hidden'
    el.style.pointerEvents = 'none'
    el.setAttribute('aria-hidden', 'true')
    el.setAttribute('inert', '')
  } else {
    el.style.opacity = geom.opacity >= 0.999 ? '1' : String(geom.opacity)
    el.style.visibility = 'visible'
    el.style.pointerEvents = geom.interactive ? 'auto' : 'none'
    el.setAttribute('aria-hidden', 'false')
    el.removeAttribute('inert')
  }
}

export function PersistentTerminal({ onAddSelectionToChat }: PersistentTerminalProps) {
  const boot = (window as Window & { __TERMINAL_BOOT__?: Record<string, number> }).__TERMINAL_BOOT__

  if (boot?.mounted !== undefined && boot.shell === undefined) {
    boot.shell = performance.now()
  }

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
      const boot = (window as Window & { __TERMINAL_BOOT__?: Record<string, number> }).__TERMINAL_BOOT__

      if (boot && boot.mounted === undefined) {
        boot.mounted = performance.now()
      }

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

    const commitGeometry = (next: OverlayGeometry): boolean => {
      if (next.visible && next.width > 0 && next.height > 0) {
        lastSizeRef.current = { width: next.width, height: next.height }
      }

      if (!sameGeometry(prev, next)) {
        prev = next
        applyOverlayGeometry(overlay, next)

        if (next.visible && next.width > 0 && next.height > 0) {
          setReady(true)

          // Same update as the rect. Waiting for the passive effect to set
          // mounted left the shell out of this commit for several hundred
          // milliseconds on the first reveal.
          if ($terminalTakeover.get()) {
            setMounted(true)
            ensureTerminal()
          }
        }

        return true
      }

      return false
    }

    // Visibility is CORRECTNESS, not perf. The rect chase below forces layout,
    // so it stays gated on the renderer pause — but `hidden` is a cheap
    // attribute walk, and skipping it while paused strands the overlay over a
    // tab the user has already switched away from: the terminal keeps covering
    // the chat, opaque and pointer-interactive, until something refocuses the
    // window. Sample it on every wake, paused or not.
    const syncHidden = () => {
      if (!$terminalTakeover.get() || isElementInHiddenPane(slot)) {
        commitGeometry(hiddenPreservingSize(lastSizeRef.current))
      }
    }

    const measure = (reason: string): boolean => {
      // The overlay is visibility:hidden while the terminal is closed. Reading
      // the slot's box on a chat-tab switch flushed the transcript layout for
      // a position nothing on screen was using.
      if (!$terminalTakeover.get()) {
        syncHidden()

        return false
      }

      if (rendererPaused()) {
        syncHidden()

        return false
      }

      markRightPanePerf('terminal-measure', reason)

      return commitGeometry(measureSlotGeometry(slot, lastSizeRef.current))
    }

    const scheduleMeasure = (reason = 'unknown') => {
      if (stopped) {
        return
      }

      // Paused: no frame is coming (and none is wanted — the rect chase is the
      // expensive half). Still settle visibility synchronously so a tab switch
      // while the window is unfocused can't leave the overlay stranded.
      if (rendererPaused()) {
        syncHidden()

        return
      }

      if (frame !== 0) {
        // A zoom that lands behind a queued frame keeps its settle pass below.
        if (reason === 'zoom') {
          pendingReason = reason
        }

        return
      }

      pendingReason = reason
      frame = window.requestAnimationFrame(() => {
        frame = 0
        const reason = pendingReason
        const changed = measure(reason)

        // Blink lags `currentCSSZoom` and `getBoundingClientRect()` by one
        // frame after `documentElement.style.zoom` changes, so a zoom trigger
        // always takes a settle pass even when the first frame matches `prev`.
        // Keep tracking continuously while a pane collapse/sash transition runs.
        if (changed || reason === 'zoom' || isLayoutTransitioning()) {
          scheduleMeasure(isLayoutTransitioning() ? 'transition-frame' : 'settle')
        }
      })
    }

    const handleVisibilityChange = () => {
      if (rendererPaused()) {
        cancelFrame()
        syncHidden()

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

    pauseController = createRendererLoopPauseController(handleVisibilityChange, { pauseWhenUnfocused: true })

    const unsubscribeTakeover = $terminalTakeover.listen(open => {
      if (!open) {
        cancelFrame()
        commitGeometry(hiddenPreservingSize(lastSizeRef.current))

        return
      }

      cancelFrame()

      if (measure('takeover') || isLayoutTransitioning()) {
        scheduleMeasure(isLayoutTransitioning() ? 'transition-frame' : 'settle')
      }
    })

    if (rendererPaused()) {
      commitGeometry(hiddenPreservingSize(lastSizeRef.current))
    } else if (measure('initial') || ($terminalTakeover.get() && isLayoutTransitioning())) {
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
    }

    if (slot.parentElement && slot.parentElement !== document.body && slot.parentElement !== document.documentElement) {
      mutationTargets.add(slot.parentElement)
    }

    for (
      let node: HTMLElement | null = slot.parentElement;
      node && node !== document.body && node !== document.documentElement;
      node = node.parentElement
    ) {
      if (
        node.hasAttribute('data-split-child-id') ||
        node.hasAttribute('data-tree-group') ||
        node.hasAttribute('data-pane-id') ||
        node.hasAttribute(PANE_HIDDEN_ATTR)
      ) {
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
          PANE_HIDDEN_ATTR,
          'data-pane-anim'
        ],
        attributes: true,
        childList: false,
        subtree: false
      })
    }

    for (let node: HTMLElement | null = slot; node; node = node.parentElement) {
      // Scroll does not bubble. Listen only on the slot's own ancestor chain,
      // so a transcript/file-tree/xterm viewport scroll elsewhere cannot wake
      // terminal positioning.
      node.addEventListener('scroll', handleScroll)
      scrollTargets.push(node)
    }

    // Nested layout-tree, side-collapse, hidden-pane, pane-state, and
    // transition start/end authorities can move or clip the slot without
    // changing its own size. Subscribe to them directly instead of observing
    // document.body / ancestor subtrees.
    const unsubscribeLayout = $layoutTree.listen(() => scheduleMeasure('layout-tree'))
    const unsubscribePanes = $paneStates.listen(() => scheduleMeasure('pane-state'))
    const unsubscribeCollapsedSides = $collapsedTreeSides.listen(() => scheduleMeasure('collapsed-sides'))
    const unsubscribeHiddenPanes = $hiddenTreePanes.listen(() => scheduleMeasure('hidden-panes'))
    const unsubscribeLayoutStart = subscribeLayoutTransitionStart(() => scheduleMeasure('layout-transition-start'))
    const unsubscribeLayoutEnd = subscribeLayoutTransitionEnd(() => scheduleMeasure('layout-settle'))
    const unsubscribeZoom = window.hermesDesktop?.zoom?.onChanged?.(() => scheduleMeasure('zoom'))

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
      unsubscribeZoom?.()
      unsubscribeTakeover()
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
      {mounted && (
        <Suspense fallback={null}>
          <TerminalWorkspaceView onAddSelectionToChat={onAddSelectionToChat} />
        </Suspense>
      )}
    </div>
  )
}
