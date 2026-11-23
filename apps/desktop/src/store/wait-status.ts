import { atom, computed } from 'nanostores'

export interface WaitStatus {
  since: number
  text: string
}

// Per-session live wait/retry status (e.g. 429 backoff countdown, slow first
// byte, provider failover). Scoped by runtime session ID so a background tile's
// retry banner never bleeds into the foreground chat.
const keyFor = (sessionId: string | null | undefined): string => sessionId ?? ''

export const $waitStatusBySession = atom<Record<string, WaitStatus>>({})

export function sessionWaitStatus(sessionId: null | string) {
  return computed($waitStatusBySession, map => map[keyFor(sessionId)] ?? null)
}

export function setSessionWaitStatus(sessionId: string | null | undefined, text: string | null): void {
  const key = keyFor(sessionId)
  const current = $waitStatusBySession.get()
  const trimmed = (text ?? '').trim()

  if (trimmed) {
    const existing = current[key]

    if (existing?.text === trimmed) {
      return
    }

    $waitStatusBySession.set({
      ...current,
      [key]: { since: existing?.since ?? Date.now(), text: trimmed }
    })

    return
  }

  if (!(key in current)) {
    return
  }

  const next = { ...current }
  delete next[key]
  $waitStatusBySession.set(next)
}
