export interface InputEventLike {
  preventDefault: () => void
}

export interface KeyboardInputLike {
  type?: string
  key?: string
  control?: boolean
  meta?: boolean
  alt?: boolean
  shift?: boolean
}

export interface ShortcutWebContentsLike {
  on: (event: 'before-input-event', listener: (event: InputEventLike, input: KeyboardInputLike) => void) => unknown
  getZoomLevel: () => number
}

export function installDevToolsShortcutListener(
  webContents: Pick<ShortcutWebContentsLike, 'on'>,
  onToggle: () => void,
  isMac: boolean
): void {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') {
      return
    }

    const rawKey = String(input.key || '')
    const key = rawKey.toLowerCase()

    const isInspectShortcut =
      rawKey === 'F12' || (isMac && input.meta && input.alt && key === 'i') || (!isMac && input.control && input.shift && key === 'i')

    if (!isInspectShortcut) {
      return
    }

    event.preventDefault()
    onToggle()
  })
}

export function installPreviewShortcutListener(
  webContents: Pick<ShortcutWebContentsLike, 'on'>,
  onClosePreview: () => void,
  isMac: boolean
): void {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') {
      return
    }

    const key = String(input.key || '').toLowerCase()
    const isCloseTabShortcut = key === 'w' && (isMac ? input.meta : input.control) && !input.alt && !input.shift

    if (!isCloseTabShortcut) {
      return
    }

    event.preventDefault()
    onClosePreview()
  })
}

export function installZoomShortcutListener(
  webContents: ShortcutWebContentsLike,
  options: {
    defaultZoomLevel: number
    zoomStep: number
    onSetZoomLevel: (nextLevel: number) => void
  },
  isMac: boolean
): void {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') {
      return
    }

    const mod = isMac ? input.meta : input.control

    if (!mod || input.alt) {
      return
    }

    const key = input.key

    if (key === '0') {
      if (input.shift) {
        return
      }

      event.preventDefault()
      options.onSetZoomLevel(options.defaultZoomLevel)
    } else if (key === '=' || key === '+') {
      event.preventDefault()
      options.onSetZoomLevel(webContents.getZoomLevel() + options.zoomStep)
    } else if (key === '-') {
      if (input.shift) {
        return
      }

      event.preventDefault()
      options.onSetZoomLevel(webContents.getZoomLevel() - options.zoomStep)
    }
  })
}
