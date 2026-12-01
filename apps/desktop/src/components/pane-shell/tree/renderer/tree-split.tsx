/**
 * Split node renderer — a flex row/column whose 1px seams double as resize
 * sashes (the seam IS the boundary — junction-owned, never doubled). Sizing
 * is the TRACK MODEL (track-model.ts): fixed tracks keep their declared size,
 * flex tracks share the leftover by weight, and an all-fixed run lets an
 * UNCAPPED last track absorb the slack (capped sidebars stay put).
 */

import { useStore } from '@nanostores/react'
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'

import {
  beginLayoutTransition,
  beginSashDrag,
  endLayoutTransition,
  endSashDrag
} from '@/components/pane-shell/geometry'
import { useContributions } from '@/contrib/react/use-contributions'
import { MOTION_EASE_IN_CSS, MOTION_EASE_OUT_CSS, motionMs } from '@/lib/motion'
import { rafCoalesce } from '@/lib/raf-coalesce'
import { cn } from '@/lib/utils'
import { $paneStates, type PaneStateSnapshot, setPaneHeightOverride, setPaneWidthOverride } from '@/store/panes'

import { $layoutEditMode } from '../../edit-mode'
import type { LayoutNode, SplitNode } from '../model'
import { allPaneIds } from '../model'
import {
  $collapsedTreeSides,
  $hiddenTreePanes,
  $narrowViewport,
  isCollapsePane,
  persistTree,
  presetSplitWeights,
  setTreeGroupMinimized,
  setTreeSplitWeights
} from '../store'

import {
  allFixedAbsorberIndex,
  COLLAPSED_ZONE_PX,
  computedPx,
  cssMax,
  edgeFixedZone,
  fixedTrackSize,
  MIN_PANE_PX,
  paneChrome,
  type PaneSizing,
  resolveCssPx,
  rootChildSide,
  shownPaneIds,
  subtreeGone,
  type TrackContext
} from './track-model'
import { TreeNode, useTreeEntering, useTreeLeaving } from './tree-node'

/** The single group id a subtree resolves to, or null when it holds several
 *  zones — the sash can only collapse a boundary that IS exactly one zone. */
function groupIdOf(node: LayoutNode): null | string {
  if (node.type === 'group') {
    return node.id
  }

  const ids = new Set(node.children.map(groupIdOf))

  return ids.size === 1 ? [...ids][0] : null
}

/**
 * The size overrides for a fixed set of panes, referentially stable until one
 * of THEM changes. Sash drags churn `$paneStates` every frame; subscribing the
 * whole map would re-render every split — this narrows each split to its own
 * subtree via a signature-gated snapshot.
 */
function useSubtreeOverrides(paneIds: readonly string[]): TrackContext['overrides'] {
  const key = paneIds.join(',')
  const cache = useRef<{ sig: string; value: Record<string, PaneStateSnapshot> }>({ sig: '\0', value: {} })

  const snapshot = useCallback(() => {
    const all = $paneStates.get()
    const sig = paneIds.map(id => `${id}:${all[id]?.widthOverride ?? ''}:${all[id]?.heightOverride ?? ''}`).join('|')

    if (cache.current.sig !== sig) {
      cache.current = { sig, value: Object.fromEntries(paneIds.flatMap(id => (all[id] ? [[id, all[id]]] : []))) }
    }

    return cache.current.value
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  return useSyncExternalStore(cb => $paneStates.listen(cb), snapshot, snapshot)
}

type TrackAnimPhase = 'entering' | 'entering-active' | 'leaving' | 'leaving-active'

interface TrackAnimState {
  phase: TrackAnimPhase
  /** Target (on enter) or starting (on leave) size along the split axis in px. */
  sizePx: number
  /** Current pixel size when interrupting an in-flight transition cleanly. */
  fromPx: number
  durationMs: number
}

const DEFAULT_FALLBACK_ENTER_PX = 280

function estimateTrackEnterPx(
  container: HTMLElement | null,
  track: string | null,
  horizontal: boolean,
  rememberedPx?: number
): number {
  if (container && track) {
    const resolved = resolveCssPx(container, track, horizontal)

    if (resolved && resolved > 32) {
      return Math.round(resolved)
    }
  }

  if (rememberedPx && rememberedPx > 32) {
    return rememberedPx
  }

  if (container) {
    const r = container.getBoundingClientRect()
    const total = horizontal ? r.width : r.height

    if (total > 0) {
      return Math.round(Math.max(220, Math.min(460, total * 0.34)))
    }
  }

  return DEFAULT_FALLBACK_ENTER_PX
}

export function TreeSplit({ node, root, rootRow }: { node: SplitNode; root?: boolean; rootRow?: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const lastSizePxRef = useRef<Map<string, number>>(new Map())
  const lockedIdsRef = useRef<Set<string>>(new Set())
  const activeSashCleanupRef = useRef<(() => void) | null>(null)
  const parentLeaving = useTreeLeaving()
  const parentEntering = useTreeEntering()
  const panes = useContributions('panes')
  const hiddenPanes = useStore($hiddenTreePanes)
  const narrow = useStore($narrowViewport)
  // Scoped to THIS subtree's panes: a sash drag writes size overrides on every
  // pointermove, but only the splits whose subtree actually resized should
  // re-render — not every split in the tree.
  const overrides = useSubtreeOverrides(useMemo(() => allPaneIds(node), [node]))
  const editMode = useStore($layoutEditMode)
  const collapsedSides = useStore($collapsedTreeSides)
  const horizontal = node.orientation === 'row'
  const axis = node.orientation

  // When the root is a column (Terminal deck, Quad), the root ROW — the one
  // the side-collapse system operates on — is a row child containing main.
  // Propagate `rootRow` to that child so its `semanticSides` fires.
  const childRootRow = (child: LayoutNode): boolean => {
    if (!root || horizontal) {
      return false
    }

    if (child.type !== 'split' || child.orientation !== 'row') {
      return false
    }

    return allPaneIds(child).some(id => paneChrome(paneFor(id)).placement === 'main')
  }

  // A pane leaves the grid when its contribution isn't registered (yet) — a
  // runtime plugin's pane collapses until the plugin loads, then appears; no
  // placeholder flash — when a chrome toggle hides it, or when the viewport
  // is narrow and the pane is collapsible (edge overlay instead).
  const paneFor = (id: string) => panes.find(p => p.id === id)

  // Layout-edit mode forces toggle-hidden panes (terminal off, review/preview
  // closed) visible so they're rearrangeable — only truly-absent (unregistered)
  // or narrow-collapsed panes stay gone. Restores itself on exit (render-only).
  const paneGone = (id: string) =>
    !paneFor(id) || (!editMode && hiddenPanes.has(id)) || (narrow && Boolean(paneChrome(paneFor(id)).collapsible))

  const trackCtx: TrackContext = { paneFor, paneGone, overrides }

  // Chrome-toggle collapse: a subtree whose every pane is gone renders
  // display:none (content stays MOUNTED — toggling back is instant), and its
  // siblings absorb the space. Narrow-collapse UNMOUNTS instead, so the edge
  // overlay owns the single live instance of the pane's content.
  // EMPTY zones only exist in editor-authored trees (normalize prunes them on
  // every structural op) — they take space in edit mode as drop targets.
  const isEmptyZone = (child: LayoutNode) => child.type === 'group' && child.panes.length === 0
  const isCollapsed = (child: LayoutNode) => subtreeGone(child, trackCtx) || (isEmptyZone(child) && !editMode)

  // Min/max clamps come from a direct GROUP child's panes (the same clamps
  // the app's Pane props express) — but ONLY when they can speak for the
  // zone: a fixed track (pure sidebar stack) or a single-pane zone. A sidebar
  // pane fronted in a mixed flex stack must not cap it. A fixed STACK
  // aggregates its panes' clamps (largest-tenant semantics, mirroring the
  // max() track basis) — the active tab's caps must never resize the zone.
  const sizingFor = (child: LayoutNode, track: string | null): PaneSizing | null => {
    if (child.type !== 'group' || child.panes.length === 0) {
      return null
    }

    const shownIds = shownPaneIds(child, trackCtx)

    if (track === null && shownIds.length !== 1) {
      return null
    }

    if (shownIds.length <= 1) {
      return (paneFor(shownIds[0])?.data as PaneSizing | undefined) ?? null
    }

    // Fixed STACK: floors take the largest declared min; caps stay unbounded
    // unless EVERY pane declares one (a single uncapped tenant uncaps the
    // zone). Same largest-tenant basis as the track size — never per-tab.
    const all = shownIds.map(id => (paneFor(id)?.data ?? {}) as PaneSizing)

    const cap = (pick: (s: PaneSizing) => string | undefined) => (all.every(pick) ? cssMax(all.map(pick)) : undefined)

    return {
      minWidth: cssMax(all.map(s => s.minWidth)),
      maxWidth: cap(s => s.maxWidth),
      minHeight: cssMax(all.map(s => s.minHeight)),
      maxHeight: cap(s => s.maxHeight)
    }
  }

  // Sashes pair each visible child with its nearest visible PREVIOUS sibling
  // (`aIndex`/`bIndex`), not blindly `i-1`/`i` — a collapsed zone in between
  // (e.g. the closed preview pane parked between main and the right rail)
  // must not swallow the seam its visible neighbors share.
  const startSash = useCallback(
    (aIndex: number, bIndex: number, e: ReactPointerEvent<HTMLDivElement>) => {
      const container = containerRef.current

      if (!container || e.button !== 0) {
        return
      }

      // Release any previous in-flight sash drag before starting a new one so
      // `sashDragDepth` can never accumulate across interrupted gestures.
      activeSashCleanupRef.current?.()

      e.preventDefault()

      const handle = e.currentTarget
      const { pointerId } = e
      const rect = container.getBoundingClientRect()
      const totalPx = horizontal ? rect.width : rect.height
      const totalWeight = node.weights.reduce((a, b) => a + b, 0) || 1
      const pxPerWeight = totalPx / totalWeight
      const start = horizontal ? e.clientX : e.clientY
      const restoreCursor = document.body.style.cursor
      const restoreSelect = document.body.style.userSelect

      // Each side of the seam resolves to a RESIZE TARGET: a fixed zone (the
      // sash writes its px override — sidebar semantics) or the flex run
      // (the sash writes weights). Sizes/clamps read from the live DOM of
      // whichever element actually owns the boundary.
      const sizeOf = (el: HTMLElement) => {
        const r = el.getBoundingClientRect()

        return horizontal ? r.width : r.height
      }

      const sideFor = (child: LayoutNode, wrapper: HTMLElement, edge: 'start' | 'end') => {
        const fixed = fixedTrackSize(child, axis, trackCtx) !== null
        const zone = fixed ? edgeFixedZone(child, edge, axis, trackCtx) : null
        const zoneEl = zone ? container.querySelector<HTMLElement>(`[data-tree-group="${zone.id}"]`) : null
        // Clamps live on the zone's split-child WRAPPER (where we render them).
        const el = zoneEl?.parentElement ?? wrapper
        const cs = window.getComputedStyle(el)
        // A tool panel (terminal / logs) may be dragged down to its collapsed
        // header — the generic 80px floor is not its floor. Below that the
        // release minimizes the zone instead of leaving a useless sliver.
        const toolZone = allPaneIds(child).length > 0 && allPaneIds(child).every(isCollapsePane)
        const floor = toolZone ? COLLAPSED_ZONE_PX : MIN_PANE_PX

        return {
          // EVERY shown pane of the zone: the zone's track is the max() of its
          // panes' sizes, so the sash writes the same px to all of them —
          // writing only the active pane would leave the zone pinned at a
          // larger sibling's width.
          paneIds: zone ? shownPaneIds(zone, trackCtx) : [],
          fixed: Boolean(zone),
          size: sizeOf(zoneEl ?? wrapper),
          min: toolZone ? floor : Math.max(floor, computedPx(horizontal ? cs.minWidth : cs.minHeight, 0)),
          max: computedPx(horizontal ? cs.maxWidth : cs.maxHeight, Number.POSITIVE_INFINITY),
          collapseId: toolZone ? (zone?.id ?? groupIdOf(child)) : null,
          floor
        }
      }

      const kidA = container.children[aIndex] as HTMLElement | undefined
      const kidB = container.children[bIndex] as HTMLElement | undefined

      if (!kidA || !kidB) {
        return
      }

      const a = sideFor(node.children[aIndex], kidA, 'end')
      const b = sideFor(node.children[bIndex], kidB, 'start')
      const a0px = a.fixed ? a.size : sizeOf(kidA)
      const b0px = b.fixed ? b.size : sizeOf(kidB)
      const lo = Math.max(a.min - a0px, b0px - b.max)
      const hi = Math.min(a.max - a0px, b0px - b.min)

      const setOverride = horizontal ? setPaneWidthOverride : setPaneHeightOverride

      try {
        handle.setPointerCapture?.(pointerId)
      } catch {
        // Synthetic events.
      }

      handle.dataset.sashActive = ''
      document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize'
      document.body.style.userSelect = 'none'
      // Suppress :root geometry-var writes for the gesture (see geometry.ts —
      // each one restyles the whole document; they republish on release).
      beginSashDrag()

      // pointermove outpaces 60fps and each write relayouts the whole pane tree,
      // so coalesce to one apply per frame (rafCoalesce commits on cleanup).
      //
      // During the gesture the store is NOT written. setTreeSplitWeights /
      // setPaneWidthOverride each mint a new tree/pane-state object, and the
      // resulting commit walks every mounted pane — measured live on a real
      // 2-session layout: 31 commits across a 58-frame drag, 20.7fps, with
      // TreeNode at 490ms and Block/Ct re-parsing markdown for 620ms. The
      // store is written ONCE on release; during the drag the seam is
      // previewed with inline styles on the same wrappers React sizes.
      //
      // Preview rules (learned the hard way — a wrong shape here left a
      // phantom gap where a hidden sidebar lived):
      //  - a FIXED side gets ONLY a flex-basis override. Its wrapper renders
      //    as `flex: 0 1 <track>`, so basis is the whole difference; grow and
      //    shrink stay React's. Crucially the flex partner is left untouched,
      //    so it keeps absorbing the remainder and no leftover gap can open.
      //  - a flex-vs-flex seam pins both sides to `0 1 <px>`. Their combined
      //    px is constant, so sibling flex tracks see the same leftover.
      //  - cleanup: a real drag commits the store once, and React's re-render
      //    rewrites the `flex` shorthand, which clears the overrides (writing
      //    the shorthand resets the longhands). A no-movement click restores
      //    the captured style attribute instead, since nothing re-renders.
      const applyShift = (shiftPx: number) => {
        if (a.fixed) {
          a.paneIds.forEach(id => setOverride(id, Math.round(a0px + shiftPx)))
        }

        if (b.fixed) {
          b.paneIds.forEach(id => setOverride(id, Math.round(b0px - shiftPx)))
        }

        if (!a.fixed && !b.fixed) {
          const weights = [...node.weights]
          // Clamped px → weights so persisted weights match what's on screen.
          weights[aIndex] = (a0px + shiftPx) / pxPerWeight
          weights[bIndex] = (b0px - shiftPx) / pxPerWeight
          setTreeSplitWeights(node.id, weights)
        }
      }

      const styleA = kidA.getAttribute('style')
      const styleB = kidB.getAttribute('style')

      const previewSide = (el: HTMLElement, fixed: boolean, px: number) => {
        if (fixed) {
          el.style.flexBasis = `${px}px`
        } else if (!a.fixed && !b.fixed) {
          el.style.flex = `0 1 ${px}px`
        }
        // Mixed seam, flex side: untouched — it absorbs what the fixed side
        // gives up, exactly as the track model would render it.
      }

      const previewShift = (shiftPx: number) => {
        previewSide(kidA, a.fixed, a0px + shiftPx)
        previewSide(kidB, b.fixed, b0px - shiftPx)
      }

      const resize = rafCoalesce(previewShift)
      let lastShift: null | number = null
      let cleaned = false

      const onMove = (ev: PointerEvent) => {
        if (cleaned) {
          return
        }

        lastShift = Math.max(lo, Math.min(hi, (horizontal ? ev.clientX : ev.clientY) - start))
        resize.push(lastShift)
      }

      const cleanup = () => {
        if (cleaned) {
          return
        }

        cleaned = true

        if (activeSashCleanupRef.current === cleanup) {
          activeSashCleanupRef.current = null
        }

        resize.finish()

        if (lastShift !== null) {
          // Dragged a tool panel down to its collapsed header? Fold the zone
          // to its rail instead of persisting a sliver — and DON'T write the
          // sliver size, so restoring brings back the size it had before.
          const collapsedSide =
            (a.collapseId && a0px + lastShift <= a.floor && a.collapseId) ||
            (b.collapseId && b0px - lastShift <= b.floor && b.collapseId) ||
            null

          if (collapsedSide) {
            setTreeGroupMinimized(collapsedSide, true)
          } else {
            // Update remembered sizes synchronously on release so an immediate
            // collapse toggle right after dragging never reads a stale width.
            const nextA = Math.round(a0px + lastShift)
            const nextB = Math.round(b0px - lastShift)

            if (nextA > 32) {
              lastSizePxRef.current.set(node.children[aIndex].id, nextA)
            }

            if (nextB > 32) {
              lastSizePxRef.current.set(node.children[bIndex].id, nextB)
            }

            // One store commit; the re-render rewrites `flex` and clears the
            // preview overrides.
            applyShift(lastShift)
          }
        } else {
          // Click without movement: nothing will re-render, so put the
          // wrappers' inline styles back exactly as React last wrote them.
          if (styleA === null) {
            kidA.removeAttribute('style')
          } else {
            kidA.setAttribute('style', styleA)
          }

          if (styleB === null) {
            kidB.removeAttribute('style')
          } else {
            kidB.setAttribute('style', styleB)
          }
        }

        // Geometry vars re-enable AFTER the final store commit above, so the
        // release publishes exactly one fresh measurement.
        endSashDrag()
        delete handle.dataset.sashActive
        document.body.style.cursor = restoreCursor
        document.body.style.userSelect = restoreSelect

        try {
          handle.releasePointerCapture?.(pointerId)
        } catch {
          // Mirror.
        }

        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', cleanup, true)
        window.removeEventListener('pointercancel', cleanup, true)
        window.removeEventListener('blur', cleanup)
        handle.removeEventListener('lostpointercapture', cleanup)
        persistTree()
      }

      activeSashCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', cleanup, true)
      window.addEventListener('pointercancel', cleanup, true)
      window.addEventListener('blur', cleanup)
      handle.addEventListener('lostpointercapture', cleanup)
    },
    // trackCtx is derived state rebuilt per render; the drag captures it once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [axis, editMode, horizontal, node.children, node.id, node.weights, hiddenPanes, narrow, overrides, panes]
  )

  // Double-click a sash: every neighbor returns to its DEFAULT size.
  //  - fixed zones (sidebar stacks): clear the drag override -> the declared
  //    width (237px etc.) comes back;
  //  - flex zones fronted by a size-declaring pane (a sidebar in a mixed
  //    stack): pin the weight so the zone lands EXACTLY on that size;
  //  - everything else: the preset's weights for this split (rearranging
  //    panes keeps the applied preset's split ids), else even distribution.
  const resetBoundary = useCallback(
    (aIndex: number, bIndex: number) => {
      const container = containerRef.current

      if (!container) {
        return
      }

      const setOverride = horizontal ? setPaneWidthOverride : setPaneHeightOverride

      for (const [child, edge] of [
        [node.children[aIndex], 'end'],
        [node.children[bIndex], 'start']
      ] as const) {
        const zone = edgeFixedZone(child, edge, axis, trackCtx)

        for (const paneId of zone ? shownPaneIds(zone, trackCtx) : []) {
          setOverride(paneId, undefined)
        }
      }

      const preset = presetSplitWeights(node.id, node.weights.length)
      const weights = preset ?? [...node.weights]

      const rect = container.getBoundingClientRect()
      const totalPx = horizontal ? rect.width : rect.height
      let pinned = false

      for (const i of [aIndex, bIndex]) {
        const child = node.children[i]

        // Fixed tracks size themselves from the declared width (override
        // cleared above) — weights only matter for FLEX zones.
        if (child.type !== 'group' || fixedTrackSize(child, axis, trackCtx) !== null) {
          continue
        }

        // The zone's natural default = the largest size any of its panes
        // declares along this axis (a sessions+terminal stack is still a
        // 237px sidebar at heart, whichever chip is fronted).
        let px: number | null = null

        for (const paneId of shownPaneIds(child, trackCtx)) {
          const sizing = (paneFor(paneId)?.data ?? {}) as PaneSizing
          const css = horizontal ? sizing.width : sizing.height
          const resolved = css ? resolveCssPx(container, css, horizontal) : null

          if (resolved !== null) {
            px = Math.max(px ?? 0, resolved)
          }
        }

        if (px === null || px <= 0 || px >= totalPx) {
          continue
        }

        const others = weights.reduce((sum, w, j) => (j === i ? sum : sum + w), 0)

        if (others > 0) {
          weights[i] = (px * others) / (totalPx - px)
          pinned = true
        }
      }

      setTreeSplitWeights(node.id, !preset && !pinned ? weights.map(() => 1) : weights)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [axis, editMode, horizontal, node.children, node.id, node.weights, hiddenPanes, narrow, overrides, panes]
  )

  // A run of ONLY fixed tracks can't fill the container (grow-0 all around
  // leaves dead space — e.g. terminal + logs split into two 38vh zones with
  // the rail above them collapsed). An UNCAPPED last track absorbs the
  // leftover; capped sidebars (review/files) keep their max and stay put.
  const isMinimized = (child: LayoutNode) => child.type === 'group' && Boolean(child.minimized)

  // SEMANTIC side collapse (titlebar toggles / ⌘B / ⌘J): at the ROOT row,
  // ⌘B owns the sessions column and ⌘J the other side columns — by pane
  // placement, NOT position, so a ⌘\ flip moves the columns without
  // rewiring the toggles (main parity). In edit mode sides stay visible.
  // `rootRow` covers both a row root (Default, Focus) and a row nested inside
  // a column root (Terminal deck, Quad) — wherever the side columns live.
  const semanticSides = rootRow && horizontal && collapsedSides.size > 0 && !editMode

  const sideGone = (i: number) => {
    if (!semanticSides) {
      return false
    }

    const side = rootChildSide(node.children[i], paneFor)

    return side !== null && collapsedSides.has(side)
  }

  // One pass per child: collapse/minimize state, resolved fixed track, clamps,
  // and narrow-unmount flag. fixedTrackSize + subtreeGone each re-walk the
  // subtree, so resolve them ONCE here instead of per read below.
  const tracks = node.children.map((child, i) => {
    const minimized = isMinimized(child)
    const collapsed = isCollapsed(child) || sideGone(i)
    const track = minimized || collapsed ? null : fixedTrackSize(child, axis, trackCtx)
    const sizing = minimized || collapsed ? null : sizingFor(child, track)
    // Narrow-collapse UNMOUNTS (the edge overlay owns the live instance) — but
    // only for panes the breakpoint collapsed, not ones a chrome toggle hid.
    const narrowCollapsed = narrow && collapsed && allPaneIds(child).some(id => !hiddenPanes.has(id))

    return { child, collapsed, minimized, narrowCollapsed, sizing, track }
  })

  // Smooth docked pane push-expand / pull-collapse state machine.
  // While animating, the wrapper transitions `flex-basis` + `opacity` while
  // locking inner content to `--pane-anim-size` (zero internal text reflow!)
  // and holding `beginLayoutTransition()` so `:root` geometry vars and xterm
  // `fit()` wait for settle instead of thrashing every frame.
  const [animMap, setAnimMap] = useState<Record<string, TrackAnimState>>({})
  const prevCollapsedRef = useRef<Map<string, boolean>>(new Map())
  const timersRef = useRef<Map<string, number>>(new Map())
  const rafsRef = useRef<Map<string, number>>(new Map())

  const clearAnimHandles = useCallback((id: string) => {
    const t = timersRef.current.get(id)

    if (t !== undefined) {
      window.clearTimeout(t)
      timersRef.current.delete(id)
    }

    const r = rafsRef.current.get(id)

    if (r !== undefined) {
      window.cancelAnimationFrame(r)
      rafsRef.current.delete(id)
    }
  }, [])

  const acquireLock = useCallback((id: string) => {
    if (!lockedIdsRef.current.has(id)) {
      lockedIdsRef.current.add(id)
      beginLayoutTransition()
    }
  }, [])

  const releaseLock = useCallback((id: string) => {
    if (lockedIdsRef.current.delete(id)) {
      endLayoutTransition()
    }
  }, [])

  // Release any outstanding transition locks, active sash drags, & timers if this split unmounts mid-flight.
  useEffect(() => {
    const timers = timersRef.current
    const rafs = rafsRef.current
    const locks = lockedIdsRef.current

    return () => {
      activeSashCleanupRef.current?.()
      timers.forEach(t => window.clearTimeout(t))
      timers.clear()
      rafs.forEach(r => window.cancelAnimationFrame(r))
      rafs.clear()
      locks.forEach(() => endLayoutTransition())
      locks.clear()
    }
  }, [])

  // Continuously track each direct child's live axis size whenever it is not
  // animating, so collapsing after a sash drag or window resize starts from
  // the exact current pixel size rather than a stale remembered measurement.
  const childIdsSig = node.children.map(c => c.id).join('|')

  useEffect(() => {
    const container = containerRef.current

    if (!container || typeof ResizeObserver === 'undefined') {
      return
    }

    const record = (el: HTMLElement) => {
      const id = el.dataset.splitChildId

      if (!id || lockedIdsRef.current.has(id)) {
        return
      }

      const rect = el.getBoundingClientRect()
      const px = Math.round(horizontal ? rect.width : rect.height)

      if (px > 32) {
        lastSizePxRef.current.set(id, px)
      }
    }

    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target instanceof HTMLElement) {
          record(entry.target)
        }
      }
    })

    for (const child of Array.from(container.children)) {
      if (child instanceof HTMLElement && child.dataset.splitChildId) {
        ro.observe(child)
        record(child)
      }
    }

    return () => ro.disconnect()
  }, [childIdsSig, horizontal])

  const collapseSig = tracks
    .map(t => `${t.child.id}:${t.collapsed ? 1 : 0}:${t.narrowCollapsed ? 1 : 0}:${t.minimized ? 1 : 0}`)
    .join('|')

  useLayoutEffect(() => {
    // While an ancestor split is pulling this entire subtree out, freeze inner
    // state and skip redundant nested exit animations / opacity stacking.
    if (parentLeaving) {
      return
    }

    const container = containerRef.current
    const containerRect = container?.getBoundingClientRect()
    const containerHidden = !containerRect || (containerRect.width === 0 && containerRect.height === 0)
    const prevMap = prevCollapsedRef.current
    const enterMs = motionMs(210)
    const exitMs = motionMs(155)
    const canAnimate = enterMs > 0 && exitMs > 0 && !editMode && !parentEntering && !containerHidden

    // Capture live pixel sizes of currently visible non-animating children before any state flip.
    if (container && !containerHidden) {
      tracks.forEach((t, idx) => {
        if (!t.collapsed && !t.minimized && !lockedIdsRef.current.has(t.child.id)) {
          const el = container.children[idx] as HTMLElement | undefined

          if (el) {
            const rect = el.getBoundingClientRect()
            const px = Math.round(horizontal ? rect.width : rect.height)

            if (px > 32) {
              lastSizePxRef.current.set(t.child.id, px)
            }
          }
        }
      })
    }

    const updates: Array<{ id: string; state: TrackAnimState }> = []
    const clears: string[] = []

    tracks.forEach((t, idx) => {
      const id = t.child.id
      const wasCollapsed = prevMap.get(id)

      // While an ancestor split is sliding out, keep previously visible inner
      // children frozen until the outer exit completes so panes never blank out
      // on frame 1 or trigger redundant inner collapse animations.
      if (parentLeaving) {
        if (wasCollapsed === false && t.collapsed) {
          return
        }

        prevMap.set(id, t.collapsed)

        return
      }

      prevMap.set(id, t.collapsed)

      // Never animate initial mount, edit mode, minimized rails, or narrow-overlay swaps.
      if (wasCollapsed === undefined || wasCollapsed === t.collapsed || !canAnimate || t.narrowCollapsed || t.minimized) {
        if (t.narrowCollapsed || !canAnimate) {
          clearAnimHandles(id)
          releaseLock(id)
          clears.push(id)
        }

        return
      }

      const el = container?.children[idx] as HTMLElement | undefined
      const liveRect = el ? el.getBoundingClientRect() : null
      const livePx = liveRect ? Math.round(horizontal ? liveRect.width : liveRect.height) : 0

      if (wasCollapsed && !t.collapsed) {
        // Hidden -> Visible: smooth push-expand from 0px (or interrupted mid-leave px) to targetPx.
        const targetPx = estimateTrackEnterPx(container, t.track, horizontal, lastSizePxRef.current.get(id))
        const fromPx = lockedIdsRef.current.has(id) && livePx > 2 && livePx < targetPx ? livePx : 0
        updates.push({
          id,
          state: { durationMs: enterMs, fromPx, phase: 'entering', sizePx: targetPx }
        })
      } else if (!wasCollapsed && t.collapsed) {
        // Visible -> Hidden: smooth pull-collapse from livePx -> 0px before settling to display:none.
        const startPx = livePx > 24 ? livePx : (lastSizePxRef.current.get(id) ?? 0)

        if (startPx > 24) {
          lastSizePxRef.current.set(id, startPx)
          updates.push({
            id,
            state: { durationMs: exitMs, fromPx: startPx, phase: 'leaving', sizePx: startPx }
          })
        }
      }
    })

    // Prune tracking entries for children removed from this split.
    const liveIds = new Set(tracks.map(t => t.child.id))

    for (const id of [...prevMap.keys()]) {
      if (!liveIds.has(id)) {
        prevMap.delete(id)
        lastSizePxRef.current.delete(id)
        clearAnimHandles(id)
        releaseLock(id)
        clears.push(id)
      }
    }

    if (updates.length === 0 && clears.length === 0) {
      return
    }

    setAnimMap(prev => {
      let next = prev

      for (const id of clears) {
        if (id in next) {
          if (next === prev) {
            next = { ...prev }
          }

          delete next[id]
        }
      }

      for (const u of updates) {
        if (next === prev) {
          next = { ...prev }
        }

        next[u.id] = u.state
      }

      return next
    })

    for (const { id, state } of updates) {
      clearAnimHandles(id)
      acquireLock(id)

      const nextPhase: TrackAnimPhase = state.phase === 'entering' ? 'entering-active' : 'leaving-active'

      // Double-rAF guarantees the browser paints the initial frame (`0px` or `startPx`)
      // before arming the CSS transition to the destination size.
      const raf1 = window.requestAnimationFrame(() => {
        const raf2 = window.requestAnimationFrame(() => {
          rafsRef.current.delete(id)
          setAnimMap(prev => (prev[id] ? { ...prev, [id]: { ...prev[id], phase: nextPhase } } : prev))
        })

        rafsRef.current.set(id, raf2)
      })

      rafsRef.current.set(id, raf1)

      const timer = window.setTimeout(() => {
        timersRef.current.delete(id)
        clearAnimHandles(id)
        releaseLock(id)

        if (state.phase === 'entering') {
          const containerEl = containerRef.current

          if (containerEl) {
            for (const childEl of Array.from(containerEl.children)) {
              if (childEl instanceof HTMLElement && childEl.dataset.splitChildId === id) {
                const rect = childEl.getBoundingClientRect()
                const px = Math.round(horizontal ? rect.width : rect.height)

                if (px > 32) {
                  lastSizePxRef.current.set(id, px)
                }

                break
              }
            }
          }
        }

        setAnimMap(prev => {
          if (!(id in prev)) {
            return prev
          }

          const next = { ...prev }
          delete next[id]

          return next
        })
      }, state.durationMs + 48)

      timersRef.current.set(id, timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapseSig, editMode, horizontal, parentEntering, parentLeaving])

  const canAnimateNow = motionMs(210) > 0 && motionMs(155) > 0 && !editMode

  const childMotionState = (index: number) => {
    const t = tracks[index]
    const id = t.child.id
    const anim = animMap[id]
    const wasCollapsed = prevCollapsedRef.current.get(id)
    const knownPx = lastSizePxRef.current.get(id) ?? 0
    const frozenByParent = Boolean(parentLeaving && t.collapsed && wasCollapsed === false)

    const pendingLeaving = Boolean(
      !parentLeaving && !anim && canAnimateNow && !t.narrowCollapsed && !t.minimized && wasCollapsed === false && t.collapsed && knownPx > 24
    )

    const pendingEntering = Boolean(
      !parentLeaving &&
        !parentEntering &&
        !anim &&
        canAnimateNow &&
        !t.narrowCollapsed &&
        !t.minimized &&
        wasCollapsed === true &&
        !t.collapsed
    )

    const leaving = Boolean(anim && (anim.phase === 'leaving' || anim.phase === 'leaving-active')) || pendingLeaving
    const entering = Boolean(anim && (anim.phase === 'entering' || anim.phase === 'entering-active')) || pendingEntering
    const effectivelyCollapsed = t.collapsed && !leaving && !frozenByParent

    return { anim, effectivelyCollapsed, entering, frozenByParent, knownPx, leaving, pendingEntering, pendingLeaving }
  }

  const motionStates = tracks.map((_, i) => childMotionState(i))
  const isEffectiveCollapsed = (index: number) => motionStates[index].effectivelyCollapsed
  const isAnimatingFixed = (index: number) => {
    const m = motionStates[index]

    return Boolean(m.anim || m.pendingLeaving || m.pendingEntering || m.frozenByParent)
  }

  // Animating / parent-frozen tracks render as fixed `flex: 0 0 <px>` (`flex-grow: 0`).
  // Excluding them from `growable` keeps non-animating flex siblings normalized to
  // `sum(flex-grow) === 1` — otherwise a collapsing side whose `track` flipped to `null`
  // steals grow weight from main, leaving dead space on the far edge and pulling the
  // collapsing sidebar toward the middle of the window.
  const growable = tracks
    .map((_, i) => i)
    .filter(i => !isEffectiveCollapsed(i) && !tracks[i].minimized && !isAnimatingFixed(i))
  const allFixed = growable.length > 0 && growable.every(i => tracks[i].track !== null)

  // Only an uncapped fixed track may absorb leftover. A maxWidth/maxHeight
  // sidebar (review, files, sessions) must keep that clamp — otherwise ⌘G
  // balloons the rail and sash-remembered sizes become a flex-basis that
  // grow still expands past.
  const absorberIndex = allFixed
    ? allFixedAbsorberIndex(growable, i => (horizontal ? tracks[i].sizing?.maxWidth : tracks[i].sizing?.maxHeight))
    : -1

  // Weights are RATIOS, but CSS flex-grow is absolute: a run whose grows sum
  // below 1 fills only that fraction of the leftover (normalize's flatten
  // scales weights into the parent slot — a dock-split nested into an
  // existing column can leave grow 0.5, i.e. dead space). Renormalize the
  // flex run so its grows always sum to 1.
  const flexTotal = growable.reduce((sum, i) => sum + (tracks[i].track === null ? node.weights[i] : 0), 0)
  const grow = (i: number) => node.weights[i] / (flexTotal || 1)

  // The seam partner for a visible child: the nearest VISIBLE previous
  // sibling. Collapsed zones (a hidden pane parked mid-row) are skipped, so
  // their visible neighbors keep a shared, draggable boundary.
  const seamPartner = (i: number): number => {
    for (let j = i - 1; j >= 0; j--) {
      if (!isEffectiveCollapsed(j)) {
        return j
      }
    }

    return -1
  }

  // Which half of this row a visible child sits in — a minimized zone's rail
  // hugs the app edge it collapsed toward, so its divider stroke must face
  // the content side (left rail → stroke right, right rail → stroke left).
  const visibleOrder = tracks.map((_, j) => (isEffectiveCollapsed(j) ? -1 : j)).filter(j => j >= 0)

  const railSideFor = (i: number): 'left' | 'right' => {
    const pos = visibleOrder.indexOf(i)

    return pos >= 0 && (pos + 0.5) / visibleOrder.length > 0.5 ? 'right' : 'left'
  }

  return (
    <div
      className={cn('flex min-h-0 min-w-0 flex-1', horizontal ? 'flex-row' : 'flex-col')}
      data-native-motion="split"
      data-tree-split={node.id}
      ref={containerRef}
    >
      {tracks.map(({ child, minimized, narrowCollapsed, sizing, track }, i) => {
        const { anim, effectivelyCollapsed, entering, frozenByParent, knownPx, leaving, pendingEntering, pendingLeaving } =
          motionStates[i]

        const partner = effectivelyCollapsed ? -1 : seamPartner(i)
        const absorbs = i === absorberIndex

        let wrapperStyle: CSSProperties

        if (effectivelyCollapsed) {
          wrapperStyle = { display: 'none' }
        } else if (anim) {
          const isActivePhase = anim.phase === 'entering-active' || anim.phase === 'leaving-active'

          const targetBasis =
            anim.phase === 'entering'
              ? anim.fromPx
              : anim.phase === 'entering-active'
                ? anim.sizePx
                : anim.phase === 'leaving'
                  ? anim.fromPx
                  : 0

          const opacity = anim.phase === 'entering' || anim.phase === 'leaving-active' ? 0 : 1
          const ease = entering ? MOTION_EASE_OUT_CSS : MOTION_EASE_IN_CSS
          const opacityMs = Math.max(60, Math.round(anim.durationMs * 0.82))

          wrapperStyle = {
            '--pane-anim-size': `${anim.sizePx}px`,
            flex: `0 0 ${targetBasis}px`,
            minHeight: 0,
            minWidth: 0,
            opacity,
            overflow: 'hidden',
            pointerEvents: leaving ? 'none' : undefined,
            transition: isActivePhase
              ? `flex-basis ${anim.durationMs}ms ${ease}, opacity ${opacityMs}ms ${entering ? 'ease-out' : 'ease-in'}`
              : 'none'
          } as CSSProperties
        } else if (pendingEntering) {
          wrapperStyle = {
            '--pane-anim-size': `${knownPx > 32 ? knownPx : DEFAULT_FALLBACK_ENTER_PX}px`,
            flex: '0 0 0px',
            minHeight: 0,
            minWidth: 0,
            opacity: 0,
            overflow: 'hidden',
            pointerEvents: 'none'
          } as CSSProperties
        } else if (pendingLeaving) {
          wrapperStyle = {
            '--pane-anim-size': `${knownPx}px`,
            flex: `0 0 ${knownPx}px`,
            minHeight: 0,
            minWidth: 0,
            overflow: 'hidden',
            pointerEvents: 'none'
          } as CSSProperties
        } else if (frozenByParent) {
          wrapperStyle = {
            flex: knownPx > 24 ? `0 0 ${knownPx}px` : '1 1 0px',
            minHeight: 0,
            minWidth: 0,
            overflow: 'hidden',
            pointerEvents: 'none'
          }
        } else if (minimized) {
          wrapperStyle = { flex: '0 0 auto' }
        } else {
          wrapperStyle = {
            // One flexbox formula for everything: a sized zone is
            // grow-0 shrink-1 from its preferred basis (it yields
            // gracefully on tight windows, floored by min-width);
            // everything else splits the leftover by weight. In an
            // all-fixed run an UNCAPPED last track grows into the
            // leftover; capped sidebars stay at their declared size.
            flex: track ? `${absorbs ? 1 : 0} 1 ${track}` : `${grow(i)} ${grow(i)} 0px`,
            // Pane-declared clamps apply along THIS split's axis only
            // (a rail's width clamp shouldn't constrain its height).
            // The absorber is uncapped by selection, so dropping its
            // max is a no-op; capped tracks always keep theirs.
            minWidth: (horizontal && sizing?.minWidth) || 0,
            maxWidth: horizontal && !absorbs ? sizing?.maxWidth : undefined,
            minHeight: (!horizontal && sizing?.minHeight) || 0,
            maxHeight: horizontal || absorbs ? undefined : sizing?.maxHeight
          }
        }

        return (
          <div
            className="relative flex min-h-0 min-w-0"
            data-pane-anim={anim || pendingLeaving || pendingEntering ? (horizontal ? 'row' : 'column') : undefined}
            data-split-child-id={child.id}
            key={child.id}
            style={wrapperStyle}
          >
            {partner >= 0 && (
              <Sash
                disabled={minimized || tracks[partner].minimized || Boolean(anim) || Boolean(animMap[tracks[partner].child.id])}
                horizontal={horizontal}
                onDoubleClick={() => resetBoundary(partner, i)}
                onPointerDown={e => startSash(partner, i, e)}
              />
            )}
            {!narrowCollapsed && (
              <TreeNode
                entering={entering}
                leaving={leaving}
                node={child}
                parentAxis={axis}
                railSide={horizontal ? railSideFor(i) : undefined}
                rootRow={rootRow || childRootRow(child)}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

function Sash({
  disabled,
  horizontal,
  onDoubleClick,
  onPointerDown
}: {
  disabled?: boolean
  horizontal: boolean
  onDoubleClick?: () => void
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}) {
  return (
    <div
      className={cn(
        'group absolute z-20 [-webkit-app-region:no-drag]',
        horizontal ? 'inset-y-0 left-0 w-[9px] -translate-x-1/2' : 'inset-x-0 top-0 h-[9px] -translate-y-1/2',
        disabled ? 'pointer-events-none' : horizontal ? 'cursor-col-resize' : 'cursor-row-resize'
      )}
      onDoubleClick={disabled ? undefined : onDoubleClick}
      onPointerDown={disabled ? undefined : onPointerDown}
      role="separator"
    >
      {/* Persistent hairline: uses --ui-stroke-tertiary at 0.65 so split
          seams remain cleanly legible at rest and rise to full opacity on
          hover or while actively dragging. */}
      <span
        className={cn(
          'absolute bg-(--ui-stroke-tertiary) opacity-65 transition-opacity duration-100 group-hover:opacity-100 group-data-[sash-active]:opacity-100',
          horizontal ? 'inset-y-0 left-1/2 w-px -translate-x-1/2' : 'inset-x-0 top-1/2 h-px -translate-y-1/2'
        )}
      />
      {!disabled && (
        <span
          className={cn(
            'absolute bg-(--ui-sash-hover-border) opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-data-[sash-active]:opacity-100',
            horizontal
              ? 'inset-y-0 left-1/2 w-(--vscode-sash-hover-size,0.25rem) -translate-x-1/2'
              : 'inset-x-0 top-1/2 h-(--vscode-sash-hover-size,0.25rem) -translate-y-1/2'
          )}
        />
      )}
    </div>
  )
}
