import { useEffect, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { resetBrowseState } from '@/store/composer-input-history'

interface UseComposerPlaceholderOptions {
  disabled: boolean
  reconnecting: boolean
  sessionId: null | string | undefined
}

type PlaceholderPoolKind = 'followUp' | 'new'

interface PlaceholderSelection {
  kind: PlaceholderPoolKind
  /** Stable [0, 1) draw mapped onto whichever locale's placeholder pool is active. */
  seed: number
}

function selectPlaceholder(pool: readonly string[], seed: number): string {
  if (pool.length === 0) {
    return ''
  }

  const index = Math.min(pool.length - 1, Math.floor(Math.max(0, seed) * pool.length))

  return pool[index] ?? ''
}

/**
 * The composer's placeholder text. A resting starter (new session) / continuation
 * (existing session) slot is picked once and only re-rolled when we genuinely
 * move to a *different* conversation — the null->id persist of a freshly-started
 * session keeps its starter so the text doesn't flip mid-stream. Because we store
 * the pool kind + draw seed rather than a frozen string, locale hydration or
 * language switches immediately resolve the active locale's placeholder without
 * resetting input history browse state. While the transport is down, it swaps to
 * a reconnecting / starting message instead.
 */
export function useComposerPlaceholder({ disabled, reconnecting, sessionId }: UseComposerPlaceholderOptions): string {
  const { t } = useI18n()
  const newSessionPlaceholders = t.composer.newSessionPlaceholders
  const followUpPlaceholders = t.composer.followUpPlaceholders

  const [selection, setSelection] = useState<PlaceholderSelection>(() => ({
    kind: sessionId ? 'followUp' : 'new',
    seed: Math.random()
  }))

  const prevSessionIdRef = useRef(sessionId)

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    const prev = prevSessionIdRef.current
    prevSessionIdRef.current = sessionId

    if (prev === sessionId) {
      return
    }

    // null -> id: the new session we're already in just got persisted. Keep the
    // starter we showed instead of swapping to a follow-up under the user.
    if (prev == null && sessionId) {
      return
    }

    resetBrowseState(prev)
    setSelection({
      kind: sessionId ? 'followUp' : 'new',
      seed: Math.random()
    })
  }, [sessionId])

  const restingPlaceholder = selectPlaceholder(
    selection.kind === 'followUp' ? followUpPlaceholders : newSessionPlaceholders,
    selection.seed
  )

  // When the transport is disabled it's because the gateway isn't open.
  // Distinguish a cold start ("Starting Hermes...") from a dropped connection
  // we're trying to restore. During reconnect, keep the textbox editable so a
  // flaky network doesn't block drafting; only submit/backend actions stay
  // disabled until the gateway is open again.
  return disabled
    ? reconnecting
      ? t.composer.placeholderReconnecting
      : t.composer.placeholderStarting
    : restingPlaceholder
}
