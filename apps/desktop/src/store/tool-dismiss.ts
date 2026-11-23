import { atom, computed, type ReadableAtom } from 'nanostores'

type DismissedToolRows = Record<string, true>

const MAX_DISMISSED_ROWS = 500
const MAX_DISMISSED_ATOMS = 300

// Tool rows the user has locally hidden via a row's dismiss control. This is a
// *view-only* hide: the underlying tool call still lives in the stored chat
// history, but once a turn has settled the user can clear a completed/failed
// row out of the way so it stops sitting at the tail of the conversation.
//
// Kept in module memory (not localStorage, unlike $toolDisclosureStates) on
// purpose: the thread is virtualized, so a dismissed row's component unmounts
// and remounts as it scrolls — component-local state would forget the dismissal
// and the row would pop back. Storing it here survives those remounts for the
// life of the app session, while a reload restores every row in place rather
// than permanently rewriting history from a stray click.
export const $dismissedToolRows = atom<DismissedToolRows>({})

const dismissedCache = new Map<string, ReadableAtom<boolean>>()

function evictIdleAtoms<T>(cache: Map<string, ReadableAtom<T>>, maxEntries: number): void {
  if (cache.size <= maxEntries) {
    return
  }

  for (const [key, entry] of cache) {
    if (cache.size <= maxEntries) {
      break
    }

    if ((entry as { lc?: number }).lc === 0) {
      cache.delete(key)
    }
  }

  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value

    if (oldest === undefined) {
      break
    }

    cache.delete(oldest)
  }
}

export function $toolRowDismissed(id: string): ReadableAtom<boolean> {
  let cached = dismissedCache.get(id)

  if (cached) {
    dismissedCache.delete(id)
    dismissedCache.set(id, cached)

    return cached
  }

  cached = computed($dismissedToolRows, rows => Boolean(rows[id]))
  dismissedCache.set(id, cached)
  evictIdleAtoms(dismissedCache, MAX_DISMISSED_ATOMS)

  return cached
}

export function dismissToolRow(id: string) {
  const current = $dismissedToolRows.get()

  if (!id || current[id]) {
    return
  }

  const next: DismissedToolRows = { ...current, [id]: true }
  const keys = Object.keys(next)

  if (keys.length > MAX_DISMISSED_ROWS) {
    for (const staleKey of keys.slice(0, keys.length - MAX_DISMISSED_ROWS)) {
      delete next[staleKey]
    }
  }

  $dismissedToolRows.set(next)
}

export function clearDismissedToolRows() {
  if (Object.keys($dismissedToolRows.get()).length === 0) {
    return
  }

  $dismissedToolRows.set({})
}
