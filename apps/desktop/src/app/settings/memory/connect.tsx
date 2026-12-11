import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { getMemoryProviderOAuthStatus, startMemoryProviderOAuth } from '@/hermes'
import { useI18n } from '@/i18n'
import { Check, ExternalLink, Loader2 } from '@/lib/icons'
import { refreshMemoryStatus } from '@/store/memory-status'
import { notifyError } from '@/store/notifications'
import type { MemoryProviderOAuthStatus } from '@/types/hermes'

import { useSettingsRequestScope } from '../profile-scope'

const POLL_MS = 1500
const POLL_TIMEOUT_MS = 120_000

// Small connect affordance rendered under the provider dropdown. Capability is
// backend-driven: the status route 404s for providers without an oauth_flow
// module, so non-OAuth providers render nothing.
export function MemoryConnect({ profile: requestedProfile, provider }: { profile?: string; provider: string }) {
  const { locale } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'
  const profile = useSettingsRequestScope(requestedProfile)
  const [capable, setCapable] = useState<'no' | 'unknown' | 'yes'>('unknown')
  const [connected, setConnected] = useState(false)
  const [auth, setAuth] = useState<MemoryProviderOAuthStatus['auth']>(null)
  const [phase, setPhase] = useState<'error' | 'idle' | 'pending'>('idle')
  const [detail, setDetail] = useState('')
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const deadline = useRef(0)

  const stop = useCallback(() => {
    if (timer.current !== null) {
      clearInterval(timer.current)
      timer.current = null
    }
  }, [])

  useEffect(() => {
    let active = true
    setCapable('unknown')
    getMemoryProviderOAuthStatus(provider, profile)
      .then(s => {
        if (!active) {
          return
        }

        setCapable('yes')
        setConnected(s.connected)
        setAuth(s.auth)
      })
      .catch(() => {
        if (active) {
          setCapable('no')
        }
      })

    return () => {
      active = false
      stop()
    }
  }, [profile, provider, stop])

  // An error message isn't sticky — it clears back to the steady state
  // (Connect link, plus the connected badge if a credential is stored).
  useEffect(() => {
    if (phase !== 'error') {
      return
    }

    const t = setTimeout(() => {
      setPhase('idle')
      setDetail('')
    }, 6000)

    return () => clearTimeout(t)
  }, [phase])

  const connect = useCallback(async () => {
    setPhase('pending')

    try {
      await startMemoryProviderOAuth(provider, profile)
    } catch (err) {
      setPhase('error')
      setDetail(
        isZh ? '无法发起连接。' : isZhHant ? '無法啟動連線。' : 'Could not start the connection.'
      )
      notifyError(err, isZh ? '发起连接失败' : isZhHant ? '啟動連線失敗' : 'Failed to start connection')

      return
    }

    deadline.current = Date.now() + POLL_TIMEOUT_MS
    stop()
    timer.current = setInterval(() => {
      void (async () => {
        try {
          const next = await getMemoryProviderOAuthStatus(provider, profile)

          if (next.state === 'pending') {
            if (Date.now() > deadline.current) {
              stop()
              setPhase('error')
              setDetail(isZh ? '连接超时 — 请重试。' : isZhHant ? '連線逾時 — 請重試。' : 'Timed out — try again.')
            }

            return
          }

          stop()
          setConnected(next.connected)
          setAuth(next.auth)

          if (next.state === 'error') {
            setPhase('error')
            setDetail(next.detail || (isZh ? '连接失败。' : isZhHant ? '連線失敗。' : 'Connection failed.'))
          } else {
            setPhase('idle')
            refreshMemoryStatus()
          }
        } catch {
          // Transient poll failure — keep trying until the deadline.
        }
      })()
    }, POLL_MS)
  }, [isZh, isZhHant, profile, provider, stop])

  const cancel = useCallback(() => {
    stop()
    setPhase('idle')
  }, [stop])

  if (capable !== 'yes') {
    return null
  }

  const connectLabel = connected
    ? auth === 'apikey'
      ? isZh
        ? '通过 OAuth 连接'
        : isZhHant
          ? '透過 OAuth 連線'
          : 'Connect via OAuth'
      : isZh
        ? '重新连接'
        : isZhHant
          ? '重新連線'
          : 'Reconnect'
    : isZh
      ? '连接'
      : isZhHant
        ? '連線'
        : 'Connect'

  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {phase === 'idle' && connected && (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <Check className="size-3" />
          {auth === 'apikey'
            ? isZh
              ? '已设置 API 密钥'
              : isZhHant
                ? '已設定 API 金鑰'
                : 'api key set'
            : isZh
              ? '已设置 OAuth'
              : isZhHant
                ? '已設定 OAuth'
                : 'oauth set'}
        </span>
      )}
      {phase === 'pending' ? (
        <>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            {isZh
              ? '等待浏览器授权…'
              : isZhHant
                ? '等待瀏覽器授權…'
                : 'Waiting for browser consent…'}
          </span>
          <Button className="h-auto p-0 text-xs" onClick={cancel} size="sm" type="button" variant="link">
            {isZh || isZhHant ? '取消' : 'Cancel'}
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
