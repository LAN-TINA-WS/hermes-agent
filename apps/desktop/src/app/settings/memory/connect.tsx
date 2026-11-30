import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { getMemoryProviderOAuthStatus, startMemoryProviderOAuth } from '@/hermes'
import { useI18n } from '@/i18n'
import { Check, ExternalLink, Loader2 } from '@/lib/icons'
import { notifyError } from '@/store/notifications'
import type { MemoryProviderOAuthStatus } from '@/types/hermes'

import { useOnProfileSwitch } from '../../hooks/use-on-profile-switch'

const POLL_MS = 1500
const POLL_TIMEOUT_MS = 120_000

// Small connect affordance rendered under the provider dropdown. Capability is
// backend-driven: the status route 404s for providers without an oauth_flow
// module, so non-OAuth providers render nothing.
export function MemoryConnect({ provider }: { provider: string }) {
  const { t } = useI18n()
  const mc = t.settings.memoryConfig
  const [capable, setCapable] = useState<'no' | 'unknown' | 'yes'>('unknown')
  const [connected, setConnected] = useState(false)
  const [auth, setAuth] = useState<MemoryProviderOAuthStatus['auth']>(null)
  const [phase, setPhase] = useState<'error' | 'idle' | 'pending'>('idle')
  const [detail, setDetail] = useState('')
  const [profileTick, setProfileTick] = useState(0)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const deadline = useRef(0)
  const aliveRef = useRef(true)
  const epochRef = useRef(0)

  const stop = useCallback(() => {
    if (timer.current !== null) {
      clearInterval(timer.current)
      timer.current = null
    }
  }, [])

  // eslint-disable-next-line no-restricted-syntax -- mount/epoch cleanup ref, not an atom mirror
  useEffect(() => {
    aliveRef.current = true

    return () => {
      aliveRef.current = false
      epochRef.current += 1
      stop()
    }
  }, [stop])

  useOnProfileSwitch(() => {
    epochRef.current += 1
    stop()
    setCapable('unknown')
    setConnected(false)
    setAuth(null)
    setPhase('idle')
    setDetail('')
    setProfileTick(tick => tick + 1)
  })

  useEffect(() => {
    let active = true
    const epoch = ++epochRef.current
    stop()
    setCapable('unknown')
    setConnected(false)
    setAuth(null)
    setPhase('idle')
    setDetail('')
    getMemoryProviderOAuthStatus(provider)
      .then(s => {
        if (!active || epochRef.current !== epoch) {
          return
        }

        setCapable('yes')
        setConnected(s.connected)
        setAuth(s.auth)
      })
      .catch(() => {
        if (active && epochRef.current === epoch) {
          setCapable('no')
        }
      })

    return () => {
      active = false
      stop()
    }
  }, [profileTick, provider, stop])

  // An error message isn't sticky — it clears back to the steady state
  // (Connect link, plus the connected badge if a credential is stored).
  useEffect(() => {
    if (phase !== 'error') {
      return
    }

    const timerId = setTimeout(() => {
      setPhase('idle')
      setDetail('')
    }, 6000)

    return () => clearTimeout(timerId)
  }, [phase])

  const connect = useCallback(async () => {
    const epoch = epochRef.current
    setPhase('pending')

    try {
      await startMemoryProviderOAuth(provider)
    } catch (err) {
      if (!aliveRef.current || epochRef.current !== epoch) {
        return
      }

      setPhase('error')
      setDetail(mc.startConnectFailed)
      notifyError(err, mc.startConnectFailedTitle)

      return
    }

    if (!aliveRef.current || epochRef.current !== epoch) {
      return
    }

    deadline.current = Date.now() + POLL_TIMEOUT_MS
    stop()
    timer.current = setInterval(() => {
      void (async () => {
        try {
          const next = await getMemoryProviderOAuthStatus(provider)

          if (!aliveRef.current || epochRef.current !== epoch) {
            stop()

            return
          }

          if (next.state === 'pending') {
            if (Date.now() > deadline.current) {
              stop()
              setPhase('error')
              setDetail(mc.connectTimedOut)
            }

            return
          }

          stop()
          setConnected(next.connected)
          setAuth(next.auth)

          if (next.state === 'error') {
            setPhase('error')
            setDetail(next.detail || mc.connectFailed)
          } else {
            setPhase('idle')
          }
        } catch {
          // Transient poll failure — keep trying until the deadline.
        }
      })()
    }, POLL_MS)
  }, [mc, provider, stop])

  const cancel = useCallback(() => {
    stop()
    setPhase('idle')
  }, [stop])

  if (capable !== 'yes') {
    return null
  }

  const connectLabel = connected ? (auth === 'apikey' ? mc.connectViaOAuth : mc.reconnect) : mc.connect

  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {phase === 'idle' && connected && (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <Check className="size-3" />
          {auth === 'apikey' ? mc.apiKeySet : mc.oauthSet}
        </span>
      )}
      {phase === 'pending' ? (
        <>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            {mc.waitingBrowserConsent}
          </span>
          <Button className="h-auto p-0 text-xs" onClick={cancel} size="sm" type="button" variant="link">
            {mc.cancel}
          </Button>
        </>
      ) : (
        <Button
          className="h-auto gap-1 p-0 text-xs"
          onClick={() => void connect()}
          size="sm"
          type="button"
          variant="link"
        >
          <ExternalLink className="size-3" />
          {connectLabel}
        </Button>
      )}
      {phase === 'error' && detail && <span className="text-destructive">{detail}</span>}
    </span>
  )
}
