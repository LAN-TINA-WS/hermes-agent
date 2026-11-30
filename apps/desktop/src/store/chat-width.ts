/**
 * Customizable conversation column & composer width.
 *
 * Stored as an integer pixel max-width (640–1440), or `0` for full-bleed
 * (`100%`). Publishes `--chat-max-width` onto `:root`; styles.css derives
 * `--composer-width` with responsive gutters so both the reading column and
 * docked composer update live.
 */

import { atom } from 'nanostores'

import { persistString, storedString } from '@/lib/storage'

const KEY = 'hermes.desktop.chat-width.v1'
const PERSIST_DEBOUNCE_MS = 150

export const CHAT_WIDTH_MIN = 640
export const CHAT_WIDTH_MAX = 1440
export const CHAT_WIDTH_DEFAULT = 832
export const CHAT_WIDTH_FULL = 0
export const CHAT_WIDTH_STEP = 16

export const CHAT_WIDTH_PRESETS = ['720', '832', '976', '1136', '0'] as const
export type ChatWidthPreset = (typeof CHAT_WIDTH_PRESETS)[number]

const normalizeChatWidth = (value: number): number => {
  if (!Number.isFinite(value)) {
    return CHAT_WIDTH_DEFAULT
  }

  const rounded = Math.round(value)

  if (rounded === CHAT_WIDTH_FULL) {
    return CHAT_WIDTH_FULL
  }

  if (rounded < 0) {
    return CHAT_WIDTH_DEFAULT
  }

  return Math.min(CHAT_WIDTH_MAX, Math.max(CHAT_WIDTH_MIN, rounded))
}

const parseStoredChatWidth = (raw: string | null): number => {
  if (raw === null) {
    return CHAT_WIDTH_DEFAULT
  }

  const trimmed = raw.trim()

  if (trimmed === '') {
    return CHAT_WIDTH_DEFAULT
  }

  if (trimmed === '0') {
    return CHAT_WIDTH_FULL
  }

  const parsed = Number(trimmed)

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return CHAT_WIDTH_DEFAULT
  }

  return normalizeChatWidth(parsed)
}

const readStoredChatWidth = (): number => parseStoredChatWidth(storedString(KEY))

function applyChatWidthCss(width: number): void {
  if (typeof document === 'undefined') {
    return
  }

  const value = width === CHAT_WIDTH_FULL ? '100%' : `${width}px`
  document.documentElement.style.setProperty('--chat-max-width', value)
}

export const $chatWidth = atom<number>(typeof window === 'undefined' ? CHAT_WIDTH_DEFAULT : readStoredChatWidth())

export function setChatWidth(width: number): void {
  $chatWidth.set(normalizeChatWidth(width))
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

  const schedulePersist = (width: number) => {
    pendingValue = String(width)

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

  applyChatWidthCss($chatWidth.get())

  $chatWidth.listen(width => {
    applyChatWidthCss(width)

    if (!syncingFromStorage) {
      schedulePersist(width)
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

    const next = parseStoredChatWidth(event.key === null ? null : event.newValue)

    if (next === $chatWidth.get()) {
      return
    }

    syncingFromStorage = true

    try {
      $chatWidth.set(next)
    } finally {
      syncingFromStorage = false
    }
  })

  window.addEventListener('beforeunload', flushPersist)
}
