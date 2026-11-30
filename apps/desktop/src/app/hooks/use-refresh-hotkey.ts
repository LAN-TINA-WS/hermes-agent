import { useEffect, useRef } from 'react'

import { usePaneVisible } from '@/components/pane-shell/pane-visibility'

/**
 * Binds the bare `r` key to a refresh action while the calling view is mounted
 * and visible (not hidden behind keep-alive or an active overlay).
 * Ignored when a modifier is held, the event repeats, or focus is in an
 * editable field (so typing "r" in a search/input never triggers it).
 */
export function useRefreshHotkey(onRefresh: () => void, enabled = true) {
  const paneVisible = usePaneVisible()
  const active = enabled && paneVisible
  const ref = useRef(onRefresh)
  ref.current = onRefresh

  useEffect(() => {
    if (!active) {
      return
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'r' && event.key !== 'R') {
        return
      }

      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat || event.isComposing) {
        return
      }

      const target = event.target as HTMLElement | null

      if (
        target?.isContentEditable ||
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return
      }

      event.preventDefault()
      ref.current()
    }

    window.addEventListener('keydown', onKeyDown)

    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active])
}
