type MainWindowLike = {
  isDestroyed: () => boolean
  webContents?: {
    isDestroyed: () => boolean
    send: (channel: string, ...args: unknown[]) => void
  } | null
}

type EnsureMainWindowOptions<T extends MainWindowLike> = {
  isReady: boolean
  createWindow: () => unknown
  focusWindow: (window: T) => unknown
  focusExisting?: boolean
}

export function isLiveWindow<T extends MainWindowLike>(window: T | null | undefined): window is T {
  if (!window || window.isDestroyed()) {
    return false
  }

  if (window.webContents && window.webContents.isDestroyed()) {
    return false
  }

  return true
}

export function sendToLiveBrowserWindows<T extends MainWindowLike>(
  windows: Iterable<T>,
  channel: string,
  ...args: unknown[]
): number {
  let delivered = 0

  for (const win of windows) {
    if (!win || win.isDestroyed()) {
      continue
    }

    const webContents = win.webContents

    if (webContents && !webContents.isDestroyed()) {
      webContents.send(channel, ...args)
      delivered += 1
    }
  }

  return delivered
}

/**
 * Pick a surviving chat window to promote to `mainWindow` when the current
 * primary window closes. Prefers full-chrome `instanceWindows` over compact
 * `sessionWindows` so Quick Entry submits, notifications, and deep links keep
 * routing to a full app window when one is available.
 */
export function selectSurvivingMainWindow<T extends MainWindowLike>(
  closedWindow: T | null | undefined,
  instanceWindows: Iterable<T>,
  sessionWindows: Iterable<T>
): T | null {
  for (const win of instanceWindows) {
    if (win !== closedWindow && isLiveWindow(win)) {
      return win
    }
  }

  for (const win of sessionWindows) {
    if (win !== closedWindow && isLiveWindow(win)) {
      return win
    }
  }

  return null
}

export function ensureMainWindow<T extends MainWindowLike>(
  window: T | null | undefined,
  { isReady, createWindow, focusWindow, focusExisting = true }: EnsureMainWindowOptions<T>
) {
  if (!window || window.isDestroyed()) {
    // a closed electron window stays truthy, so replace it before invoking native methods.
    if (isReady) {
      createWindow()
    }

    return
  }

  if (focusExisting) {
    focusWindow(window)
  }
}
