'use client'

import { useEffect, useRef } from 'react'

import type { EmbedDescriptor } from './providers/types'
import { useIsDark } from './use-is-dark'

const DEFAULT_EMBED_HEIGHT = 420
const MIN_EMBED_HEIGHT = 200
const MAX_EMBED_HEIGHT = 760

type EmbedWebview = HTMLElement & {
  executeJavaScript?: (code: string) => Promise<unknown>
}

function resolveSocialEmbedUrl(descriptor: EmbedDescriptor, theme: 'dark' | 'light'): string | null {
  let candidate: string

  if (descriptor.renderer === 'tweet') {
    const url = new URL('https://platform.twitter.com/embed/Tweet.html')
    url.searchParams.set('id', descriptor.tweetId)
    url.searchParams.set('theme', theme)
    url.searchParams.set('dnt', 'true')
    candidate = url.toString()
  } else {
    candidate = descriptor.embedUrl
  }

  try {
    const parsed = new URL(candidate)

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null
    }

    return parsed.toString()
  } catch {
    return null
  }
}

// Render social embeds (X/Twitter, Instagram, etc.) inside an isolated,
// sandboxed Electron <webview> with no preload and its own session partition so
// third-party embed scripts never execute inside the privileged main renderer.
export default function SocialEmbedRenderer({ descriptor }: { descriptor: EmbedDescriptor }) {
  const isDark = useIsDark()
  const ref = useRef<HTMLDivElement | null>(null)
  const theme = isDark ? 'dark' : 'light'
  const embedSrc = resolveSocialEmbedUrl(descriptor, theme)
  const initialHeight = descriptor.height ?? DEFAULT_EMBED_HEIGHT

  useEffect(() => {
    const container = ref.current

    if (!container || !embedSrc) {
      return
    }

    let cancelled = false
    const webview = document.createElement('webview') as EmbedWebview

    webview.className = 'block w-full border-0 bg-transparent'
    webview.style.height = `${initialHeight}px`
    webview.setAttribute('partition', 'persist:hermes-embeds')
    webview.setAttribute('webpreferences', 'contextIsolation=yes,nodeIntegration=no,sandbox=yes')
    webview.setAttribute('src', embedSrc)

    const syncHeight = () => {
      if (cancelled || typeof webview.executeJavaScript !== 'function') {
        return
      }

      void webview
        .executeJavaScript(
          'Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0)'
        )
        .then(measured => {
          if (cancelled || typeof measured !== 'number' || !Number.isFinite(measured) || measured <= 0) {
            return
          }

          const clamped = Math.min(MAX_EMBED_HEIGHT, Math.max(MIN_EMBED_HEIGHT, Math.ceil(measured)))
          webview.style.height = `${clamped}px`
        })
        .catch(() => undefined)
    }

    webview.addEventListener('did-finish-load', syncHeight)
    container.replaceChildren(webview)

    return () => {
      cancelled = true
      webview.removeEventListener('did-finish-load', syncHeight)
      webview.remove()
      container.replaceChildren()
    }
  }, [embedSrc, initialHeight])

  return (
    <div
      className="w-full overflow-hidden rounded-lg bg-transparent"
      data-slot="aui_social-embed"
      ref={ref}
      style={{ colorScheme: theme }}
    />
  )
}
