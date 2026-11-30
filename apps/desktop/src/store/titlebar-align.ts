/**
 * Horizontal alignment for the titlebar session/workspace pill (`left` | `center` | `right`).
 */

import { atom } from 'nanostores'

import { persistString, storedString } from '@/lib/storage'

const KEY = 'hermes.desktop.titlebar-align.v1'

export type TitlebarAlign = 'center' | 'left' | 'right'

export const TITLEBAR_ALIGN_OPTIONS: readonly TitlebarAlign[] = ['left', 'center', 'right']

const isTitlebarAlign = (value: string | null): value is TitlebarAlign =>
  value === 'left' || value === 'center' || value === 'right'

const readStored = (): TitlebarAlign => {
  const raw = storedString(KEY)

  return isTitlebarAlign(raw) ? raw : 'left'
}

export const $titlebarAlign = atom<TitlebarAlign>(typeof window === 'undefined' ? 'left' : readStored())

export function setTitlebarAlign(align: TitlebarAlign): void {
  if (!isTitlebarAlign(align)) {
    return
  }

  $titlebarAlign.set(align)
}

export function cycleTitlebarAlign(): TitlebarAlign {
  const current = $titlebarAlign.get()
  const next: TitlebarAlign = current === 'left' ? 'center' : current === 'center' ? 'right' : 'left'

  $titlebarAlign.set(next)

  return next
}

if (typeof window !== 'undefined') {
  let syncingFromStorage = false

  $titlebarAlign.listen(align => {
    if (!syncingFromStorage && storedString(KEY) !== align) {
      persistString(KEY, align)
    }
  })

  window.addEventListener('storage', event => {
    if (event.key !== KEY && event.key !== null) {
      return
    }

    const raw = event.key === null ? null : event.newValue
    const next: TitlebarAlign = isTitlebarAlign(raw) ? raw : 'left'

    if ($titlebarAlign.get() === next) {
      return
    }

    syncingFromStorage = true

    try {
      $titlebarAlign.set(next)
    } finally {
      syncingFromStorage = false
    }
  })
}
