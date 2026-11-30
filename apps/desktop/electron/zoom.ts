/**
 * Pure helpers for window zoom. The main process owns webContents.setZoomLevel,
 * so the menu items, the Ctrl/Cmd shortcuts, and the settings UI all funnel
 * through this one clamped scale. Percent is the user-facing unit (100 = the
 * Chromium actual-size baseline); Chromium's internal unit is the zoom level,
 * where factor = 1.2 ^ level.
 *
 * Our shipped default is the Appearance 90% preset — tight enough to feel
 * denser than Chromium 100%, and selected in the UI Scale control on first run.
 */

export const ZOOM_STORAGE_KEY = 'hermes:desktop:zoomLevel'

const ZOOM_FACTOR_BASE = 1.2
const MIN_ZOOM_LEVEL = -9
const MAX_ZOOM_LEVEL = 9

/** Half Chromium's default step; matching the shortcuts and View menu. */
export const ZOOM_STEP = 0.1

/** Appearance 90% preset. Fresh installs + Actual Size / Ctrl+0. */
export const DEFAULT_ZOOM_LEVEL = Math.log(0.9) / Math.log(ZOOM_FACTOR_BASE)

export function clampZoomLevel(value) {
  if (!Number.isFinite(value)) {
    return DEFAULT_ZOOM_LEVEL
  }

  return Math.min(Math.max(value, MIN_ZOOM_LEVEL), MAX_ZOOM_LEVEL)
}

export function zoomLevelToPercent(level) {
  return Math.round(Math.pow(ZOOM_FACTOR_BASE, clampZoomLevel(level)) * 100)
}

export function percentToZoomLevel(percent) {
  if (!Number.isFinite(percent) || percent <= 0) {
    return DEFAULT_ZOOM_LEVEL
  }

  return clampZoomLevel(Math.log(percent / 100) / Math.log(ZOOM_FACTOR_BASE))
}

/**
 * Apply a clamped zoom level to a webContents AND notify the renderer, in that
 * order. Every path that changes zoom (user action, restore-on-load, lifecycle
 * re-assert) funnels through here so the settings UI Scale control can never
 * drift from the actually-applied level — the bug where restore set the level
 * but forgot to emit 'hermes:zoom:changed', leaving the control stuck at 100%.
 * Returns the clamped level so callers can persist it.
 */
export function applyZoomLevel(webContents, level) {
  const clamped = clampZoomLevel(level)
  webContents.setZoomLevel(clamped)
  webContents.send('hermes:zoom:changed', { level: clamped, percent: zoomLevelToPercent(clamped) })

  return clamped
}

// Chromium can drop webContents zoom when a BrowserWindow is resized,
// maximized/unmaximized, minimized and restored, refocused after OS occlusion
// (switching to another maximized app and back only fires blur -> focus, not
// show/restore), or crosses onto a monitor with different display scaling.
// macOS and Windows provide trailing `resized`/`moved` events; Linux only
// provides the noisy `resize`/`move` pair, so debounce those fallbacks before
// re-applying the persisted level.
export const ZOOM_RESIZE_REASSERT_DELAY_MS = 100

export function zoomReassertWindowEvents(platform = process.platform) {
  return platform === 'linux'
    ? ['show', 'restore', 'focus', 'maximize', 'unmaximize', 'resize', 'move']
    : ['show', 'restore', 'focus', 'maximize', 'unmaximize', 'resized', 'moved']
}

export function installZoomReassertOnWindowEvents(win, reassert, platform = process.platform) {
  if (!win?.on) {
    return
  }

  let resizeTimer

  for (const event of zoomReassertWindowEvents(platform)) {
    win.on(event, () => {
      if (win.isDestroyed?.()) {
        return
      }

      if (event !== 'resize' && event !== 'move') {
        reassert()

        return
      }

      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (!win.isDestroyed?.()) {
          reassert()
        }
      }, ZOOM_RESIZE_REASSERT_DELAY_MS)
    })
  }
}

// Packaged builds load the SPA over `file:///.../dist/index.html#/...` using
// React HashRouter. Because `file://` URLs have an empty host, Chromium's
// HostZoomMap keys zoom levels by the full URL spec including `#hash` and
// `?query` (`Preferences` -> `partition.per_host_zoom_levels`). Every in-page
// hash navigation therefore switches Chromium's browser-side zoom lookup to
// that route's entry (missing -> 0.0 / 100%, or a stale zoom from an earlier
// session), which then flushes to Blink on the next SynchronizeVisualProperties
// (e.g. un-occlusion when returning from another app, or resize). Re-asserting
// the persisted zoom on `did-navigate`, main-frame `did-navigate-in-page`, and
// `did-finish-load` keeps HostZoomMap and Blink locked to the user's scale
// across every SPA route transition and reload.
export const ZOOM_REASSERT_WEB_CONTENTS_EVENTS = ['did-navigate', 'did-navigate-in-page', 'did-finish-load'] as const

export function installZoomReassertOnWebContentsEvents(webContents, reassert) {
  if (!webContents?.on) {
    return
  }

  const runIfAlive = () => {
    if (!webContents.isDestroyed?.()) {
      reassert()
    }
  }

  webContents.on('did-navigate', runIfAlive)
  webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame === false) {
      return
    }

    runIfAlive()
  })
  webContents.on('did-finish-load', runIfAlive)
}

// Mixed-DPI / multi-monitor changes (e.g. changing Windows display scaling,
// plugging/unplugging a monitor, or virtual display updates) can cause
// Chromium to re-sync visual properties and drop webContents zoom. Re-assert
// for every live chat window and clean up on window close to prevent leaks.
export function installZoomReassertOnDisplayMetricsChanged(win, screenEmitter, reassert) {
  if (!win || !screenEmitter?.on) {
    return () => {}
  }

  const onDisplayMetricsChanged = () => {
    if (win.isDestroyed?.()) {
      return
    }

    reassert()
  }

  screenEmitter.on('display-metrics-changed', onDisplayMetricsChanged)

  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp) {
      return
    }

    cleanedUp = true
    screenEmitter.removeListener?.('display-metrics-changed', onDisplayMetricsChanged)
  }

  if (win.once) {
    win.once('closed', cleanup)
  } else {
    win.on?.('closed', cleanup)
  }

  return cleanup
}

/**
 * Zoom-wiring decision per window kind. Chat windows (main + session) keep
 * global UI zoom; the pet overlay and the Quick Entry composer opt out because
 * they size their own OS window and inheriting zoom would crop/overflow them.
 *
 * Extracted so the "helper windows opt out, everything else opts in" contract is
 * unit-testable without booting a BrowserWindow or reading source.
 */
export const ZOOM_WINDOW_CONFIG = {
  chat: { zoom: true },
  petOverlay: { zoom: false },
  quickEntry: { zoom: false },
  wakeIndicator: { zoom: false }
} as const

export function zoomWiringForWindowKind(kind) {
  return ZOOM_WINDOW_CONFIG[kind] ?? ZOOM_WINDOW_CONFIG.chat
}
