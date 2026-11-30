import { useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'

import { usePaneVisible } from '@/components/pane-shell/pane-visibility'

// Read/write an enum-shaped URL search param (e.g. ?tab=foo). Used to make
// tabbed views survive a refresh. Always navigates with replace so tab clicks
// don't pile up in history. Freezes the last valid value while the hosting
// keep-alive pane is hidden or covered by an overlay so unrelated routes (e.g.
// opening Settings `?tab=config:model`) never reset tabs or discard drafts.
export function useRouteEnumParam<T extends string>(
  key: string,
  values: readonly T[],
  fallback: T,
  active?: boolean
): [T, (next: T) => void] {
  const { hash, pathname, search } = useLocation()
  const navigate = useNavigate()
  const paneVisible = usePaneVisible()
  const isActive = active ?? paneVisible

  const liveValue = useMemo<T>(() => {
    const raw = new URLSearchParams(search).get(key)

    return raw && values.includes(raw as T) ? (raw as T) : fallback
  }, [fallback, key, search, values])

  const frozenRef = useRef<T>(liveValue)

  if (isActive) {
    frozenRef.current = liveValue
  }

  const value = isActive ? liveValue : frozenRef.current

  const setValue = useCallback(
    (next: T) => {
      frozenRef.current = next
      const params = new URLSearchParams(search)

      if (next === fallback) {
        params.delete(key)
      } else {
        params.set(key, next)
      }

      const qs = params.toString()
      navigate({ hash, pathname, search: qs ? `?${qs}` : '' }, { replace: true })
    },
    [fallback, hash, key, navigate, pathname, search]
  )

  return [value, setValue]
}
