/**
 * Customizable synchronized text size for sidebar rows, chat prose, and composer.
 *
 * Stored as an integer pixel size (12–18, default 14). Publishes
 * `--app-font-size` and `--app-tool-font-size` onto `:root` so left sidebar
 * session titles, chat messages, and composer input always stay in 1:1 lockstep.
 */

import { atom } from 'nanostores'

import { persistString, storedString } from '@/lib/storage'

const KEY = 'hermes.desktop.font-size.v1'
const PERSIST_DEBOUNCE_MS = 150

export const FONT_SIZE_MIN = 12
export const FONT_SIZE_MAX = 18
export const FONT_SIZE_DEFAULT = 14
export const FONT_SIZE_STEP = 1

export const FONT_SIZE_PRESETS = ['12', '13', '14', '15', '16'] as const
export type FontSizePreset = (typeof FONT_SIZE_PRESETS)[number]

const normalizeFontSize = (value: number): number => {
  if (!Number.isFinite(value)) {
    return FONT_SIZE_DEFAULT
  }

  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(value)))
}

const parseStoredFontSize = (raw: string | null): number => {
  if (raw === null) {
    return FONT_SIZE_DEFAULT
  }

  const trimmed = raw.trim()

  if (trimmed === '') {
    return FONT_SIZE_DEFAULT
  }

  const parsed = Number(trimmed)

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return FONT_SIZE_DEFAULT
  }

  return normalizeFontSize(parsed)
}

const readStoredFontSize = (): number => parseStoredFontSize(storedString(KEY))

function applyFontSizeCss(size: number): void {
  if (typeof document === 'undefined') {
    return
  }

  const root = document.documentElement.style
  root.setProperty('--app-font-size', `${size}px`)
  root.setProperty('--app-tool-font-size', `${Math.max(10.5, size - 2)}px`)
}

export const $fontSize = atom<number>(typeof window === 'undefined' ? FONT_SIZE_DEFAULT : readStoredFontSize())

export function setFontSize(size: number): void {
  $fontSize.set(normalizeFontSize(size))
}

if (typeof window !== 'undefined') {
  let persistTimer: number | null = null
  let pendingValue: string | null = null
  let syncingFromStorage = false

  const flushPersist = () => {
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer)
      persistTimer = null
    }

    if (pendingValue !== null) {
      const value = pendingValue
      pendingValue = null
      persistString(KEY, value)
    }
  }

  const schedulePersist = (size: number) => {
    pendingValue = String(size)

    if (persistTimer !== null) {
      window.clearTimeout(persistTimer)
    }

    persistTimer = window.setTimeout(() => {
      persistTimer = null
      const value = pendingValue
      pendingValue = null

      if (value !== null) {
        persistString(KEY, value)
      }
    }, PERSIST_DEBOUNCE_MS)
  }

  applyFontSizeCss($fontSize.get())

  $fontSize.listen(size => {
    applyFontSizeCss(size)

    if (!syncingFromStorage) {
      schedulePersist(size)
    }
  })

  window.addEventListener('storage', event => {
    if (event.key !== KEY && event.key !== null) {
      return
    }

    if (persistTimer !== null) {
      window.clearTimeout(persistTimer)
      persistTimer = null
    }

    pendingValue = null

    const next = parseStoredFontSize(event.key === null ? null : event.newValue)

    if (next === $fontSize.get()) {
      return
    }

    syncingFromStorage = true

    try {
      $fontSize.set(next)
    } finally {
      syncingFromStorage = false
    }
  })

  window.addEventListener('beforeunload', flushPersist)
}
