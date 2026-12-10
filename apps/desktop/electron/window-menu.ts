import type { MenuItemConstructorOptions } from 'electron'

import { getElectronLocale, tElectron } from './i18n'

interface WindowMenuItem extends MenuItemConstructorOptions {
  submenu: MenuItemConstructorOptions[]
}

function windowMenuTemplate(isMac: boolean): WindowMenuItem {
  const locale = getElectronLocale()
  const isLocalized = locale !== 'en'

  return {
    label: isLocalized ? tElectron('menu.window', undefined, locale) : 'Window',
    // Mark the macOS menu as AppKit's standard Window menu. Without this role,
    // macOS still exposes tiling from the green button but does not attach its
    // Move & Resize commands (and their keyboard shortcuts) to the app menu.
    ...(isMac ? { role: 'windowMenu' } : {}),
    submenu: isMac
      ? [
          { role: 'minimize', ...(isLocalized ? { label: tElectron('menu.minimize', undefined, locale) } : {}) },
          { role: 'zoom', ...(isLocalized ? { label: tElectron('menu.zoom', undefined, locale) } : {}) },
          { role: 'front', ...(isLocalized ? { label: tElectron('menu.front', undefined, locale) } : {}) }
        ]
      : // Click-only Close: the `close` role would register its default
        // CommandOrControl+W accelerator, claiming the chord before the
        // before-input-event run that routes a terminal-focused Ctrl+W to the
        // shell's word erase (#65457). The menu item still closes the focused
        // window when clicked.
        [
          { role: 'minimize', ...(isLocalized ? { label: tElectron('menu.minimize', undefined, locale) } : {}) },
          {
            click: (_menuItem, window) => window?.close(),
            label: isLocalized ? tElectron('menu.close', undefined, locale) : 'Close',
            registerAccelerator: false
          }
        ]
  }
}

export { windowMenuTemplate }
