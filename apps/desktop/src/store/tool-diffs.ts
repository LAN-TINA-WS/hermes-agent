import { atom, computed, type ReadableAtom } from 'nanostores'

const MAX_TOOL_DIFFS = 200
const MAX_DIFF_ATOMS = 256

const $toolDiffs = atom<Record<string, string>>({})

// Per-tool derived atoms, cached by toolCallId. A `ToolEntry` subscribes only
// to its own id's diff, so recording a diff for one tool re-renders that one
// row -- not every mounted tool row. computed() only notifies when the derived
// string actually changes, so unrelated writes to the map are inert here.
const inlineDiffCache = new Map<string, ReadableAtom<string>>()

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

export function recordToolDiff(toolCallId: string, diff: string) {
  if (!toolCallId || !diff) {
    return
  }

  const current = $toolDiffs.get()

  if (current[toolCallId] === diff) {
    return
  }

  const next: Record<string, string> = { ...current }
  delete next[toolCallId]
  next[toolCallId] = diff

  const keys = Object.keys(next)

  if (keys.length > MAX_TOOL_DIFFS) {
    for (const staleKey of keys.slice(0, keys.length - MAX_TOOL_DIFFS)) {
      delete next[staleKey]
    }
  }

  $toolDiffs.set(next)
}

export function getToolDiff(toolCallId: string): string {
  return toolCallId ? $toolDiffs.get()[toolCallId] || '' : ''
}

export function $toolInlineDiff(toolCallId: string): ReadableAtom<string> {
  let cached = inlineDiffCache.get(toolCallId)

  if (cached) {
    inlineDiffCache.delete(toolCallId)
    inlineDiffCache.set(toolCallId, cached)

    return cached
  }

  cached = computed($toolDiffs, diffs => (toolCallId ? diffs[toolCallId] || '' : ''))
  inlineDiffCache.set(toolCallId, cached)
  evictIdleAtoms(inlineDiffCache, MAX_DIFF_ATOMS)

  return cached
}
