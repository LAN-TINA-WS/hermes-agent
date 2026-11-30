/**
 * Pure geometry helpers for window-state.json — restoring the main window's
 * size, position, and maximized flag across launches. Side-effect-free so the
 * part that actually matters (rejecting garbage + off-screen bounds) is
 * unit-testable without booting Electron; main.ts owns the file I/O and the
 * live `screen` displays.
 */

// Defaults mirror the historical hardcoded BrowserWindow size; MIN_* mirror its
// minWidth/minHeight so a restored size never undershoots what the live window
// allows. A fresh install (no saved state) is byte-identical to before.
const DEFAULT_WIDTH = 1220
const DEFAULT_HEIGHT = 800
const MIN_WIDTH = 400
const MIN_HEIGHT = 620

// Keep at least this much of the window over a display work area before we trust
// a saved position, so the title bar stays grabbable after a monitor unplugs.
const MIN_VISIBLE = 48
// Frameless windows paint their drag region & caption buttons in the top 34px.
const TITLEBAR_STRIP_HEIGHT = 34
const MIN_TITLEBAR_VISIBLE_Y = 16

const finite = v => typeof v === 'number' && Number.isFinite(v)
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi))

interface SanitizedWindowState {
  width: number
  height: number
  isMaximized: boolean
  x?: number
  y?: number
}

// Parse raw JSON → clean state, or null if garbage. width/height are required
// and floored; x/y survive only as a finite pair; isMaximized is strict.
function sanitizeWindowState(raw?: any): SanitizedWindowState | null {
  if (!raw || typeof raw !== 'object' || !finite(raw.width) || !finite(raw.height)) {
    return null
  }

  const state: SanitizedWindowState = {
    width: Math.max(MIN_WIDTH, Math.round(raw.width)),
    height: Math.max(MIN_HEIGHT, Math.round(raw.height)),
    isMaximized: raw.isMaximized === true
  }

  if (finite(raw.x) && finite(raw.y)) {
    state.x = Math.round(raw.x)
    state.y = Math.round(raw.y)
  }

  return state
}

interface WorkAreaLike {
  x: number
  y: number
  width: number
  height: number
}

interface DisplayLike {
  workArea?: WorkAreaLike
}

function validWorkArea(display?: DisplayLike): WorkAreaLike | null {
  const a = display?.workArea

  if (!a || !finite(a.x) || !finite(a.y) || !finite(a.width) || !finite(a.height) || a.width <= 0 || a.height <= 0) {
    return null
  }

  return a
}

// Find the display whose work area overlaps the window's top titlebar strip the
// most, requiring at least MIN_VISIBLE px horizontally and MIN_TITLEBAR_VISIBLE_Y
// px vertically so frameless titlebars & caption controls stay reachable.
function findTargetDisplayWorkArea(bounds, displays): WorkAreaLike | null {
  if (!Array.isArray(displays)) {
    return null
  }

  const titlebarHeight = Math.min(TITLEBAR_STRIP_HEIGHT, Math.max(1, bounds.height))
  let best: WorkAreaLike | null = null
  let bestScore = 0

  for (const display of displays) {
    const a = validWorkArea(display)

    if (!a) {
      continue
    }

    const overlapX = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x)
    const overlapBodyY = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y)
    const overlapTitleY = Math.min(bounds.y + titlebarHeight, a.y + a.height) - Math.max(bounds.y, a.y)

    if (overlapX >= MIN_VISIBLE && overlapBodyY >= MIN_VISIBLE && overlapTitleY >= MIN_TITLEBAR_VISIBLE_Y) {
      const score = overlapX * overlapBodyY

      if (score > bestScore) {
        bestScore = score
        best = a
      }
    }
  }

  return best
}

// True when `bounds` (including its top titlebar strip) overlaps some display's
// work area enough to remain visible and draggable.
function onScreen(bounds, displays) {
  return findTargetDisplayWorkArea(bounds, displays) !== null
}

interface WindowOptions {
  width: number
  height: number
  x?: number
  y?: number
}

// Clamp a window's bounds into a target display workArea so cascaded secondary
// windows or restored multi-monitor windows never overhang off-screen.
function clampBoundsToWorkArea(
  bounds: { x: number; y: number; width: number; height: number },
  workArea: WorkAreaLike | null | undefined
): { x: number; y: number; width: number; height: number } {
  if (!workArea) {
    return bounds
  }

  const width = clamp(bounds.width, MIN_WIDTH, Math.max(MIN_WIDTH, workArea.width))
  const height = clamp(bounds.height, MIN_HEIGHT, Math.max(MIN_HEIGHT, workArea.height))
  const maxX = workArea.x + Math.max(0, workArea.width - width)
  const maxY = workArea.y + Math.max(0, workArea.height - height)

  return {
    width,
    height,
    x: clamp(bounds.x, workArea.x, maxX),
    y: clamp(bounds.y, workArea.y, maxY)
  }
}

// Sanitized state (or null) → BrowserWindow size/position options. Always sets
// width/height, capped to the target display's workArea (when x/y is on-screen)
// or the largest current display otherwise. Sets x/y only when still on-screen.
function computeWindowOptions(state, displays): WindowOptions {
  const opts: WindowOptions = {
    width: finite(state?.width) ? state.width : DEFAULT_WIDTH,
    height: finite(state?.height) ? state.height : DEFAULT_HEIGHT
  }

  const list = Array.isArray(displays) ? displays : []
  const hasPosition = Boolean(state && finite(state.x) && finite(state.y))
  const targetArea = hasPosition
    ? findTargetDisplayWorkArea({ x: state.x, y: state.y, width: opts.width, height: opts.height }, list)
    : null

  if (targetArea) {
    const origWidth = opts.width
    const origHeight = opts.height

    opts.width = clamp(opts.width, MIN_WIDTH, Math.max(MIN_WIDTH, targetArea.width))
    opts.height = clamp(opts.height, MIN_HEIGHT, Math.max(MIN_HEIGHT, targetArea.height))

    if (opts.width !== origWidth || opts.height !== origHeight) {
      const clamped = clampBoundsToWorkArea(
        { x: state.x, y: state.y, width: opts.width, height: opts.height },
        targetArea
      )

      opts.x = clamped.x
      opts.y = clamped.y
    } else if (
      onScreen({ x: state.x, y: state.y, width: opts.width, height: opts.height }, [{ workArea: targetArea }])
    ) {
      opts.x = state.x
      opts.y = state.y
    }

    return opts
  }

  const cap = list.reduce(
    (m, display) => {
      const a = validWorkArea(display)

      return a ? { width: Math.max(m.width, a.width), height: Math.max(m.height, a.height) } : m
    },
    { width: 0, height: 0 }
  )

  if (cap.width && cap.height) {
    opts.width = clamp(opts.width, MIN_WIDTH, Math.max(MIN_WIDTH, cap.width))
    opts.height = clamp(opts.height, MIN_HEIGHT, Math.max(MIN_HEIGHT, cap.height))
  }

  return opts
}

// Trailing debounce: collapse a burst of resize/move events (Linux fires many
// mid-drag) into a single run `delayMs` after the last. `.flush()` runs now and
// cancels the pending timer — used on close, before the window is gone.
function debounce(fn, delayMs) {
  let timer = null

  const debounced = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn()
    }, delayMs)
  }

  debounced.flush = () => {
    clearTimeout(timer)
    timer = null
    fn()
  }

  return debounced
}

export {
  clampBoundsToWorkArea,
  computeWindowOptions,
  debounce,
  DEFAULT_HEIGHT,
  DEFAULT_WIDTH,
  findTargetDisplayWorkArea,
  MIN_HEIGHT,
  MIN_VISIBLE,
  MIN_WIDTH,
  onScreen,
  sanitizeWindowState
}
