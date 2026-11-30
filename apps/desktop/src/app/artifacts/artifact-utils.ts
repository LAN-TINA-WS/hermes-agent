import { translateNow } from '@/i18n/runtime'
import { isRemoteGateway, mediaExternalUrl, mediaStreamUrl, resolveMediaDisplaySrc } from '@/lib/media'
import type { ArtifactApiItem, SessionInfo, SessionMessage } from '@/types/hermes'

export type ArtifactKind = 'image' | 'file' | 'link'
export type ArtifactFilter = 'all' | ArtifactKind
export const ARTIFACT_FILTERS: readonly ArtifactFilter[] = ['all', 'image', 'file', 'link']

export interface ArtifactRecord {
  id: string
  kind: ArtifactKind
  value: string
  href: string
  label: string
  sessionId: string
  sessionTitle: string
  timestamp: number
}

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g
const URL_RE = /https?:\/\/[^\s<>"')\]}\\]+/g
const WIN_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/
const PATH_RE = /(^|[\s("'`])((?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/]|\\\\)(?:[^\s"'`<>\]}\\]|\\(?![\\"']))+(?:\.[a-z0-9]{1,8})?)/gi
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?.*)?$/i
const FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|pdf|txt|json|md|csv|zip|tar|gz|mp3|wav|mp4|mov)(?:\?.*)?$/i
const KEY_HINT_RE = /(path|file|url|image|artifact|output|download|result|target)/i

function fallbackSessionTitle(): string {
  return translateNow('chatExtras.untitledSession')
}

function artifactSessionTitle(session: SessionInfo): string {
  return session.title?.trim() || session.preview?.trim() || fallbackSessionTitle()
}

function normalizeValue(raw: string): string {
  let value = raw.trim()

  if (!value) {
    return ''
  }

  if (/^https?:\/\//i.test(value)) {
    // Strip JSON-escaped sequences (`\"`, `\n`, `\t`, `\\`) that can follow
    // an inline URL embedded inside non-JSON string dumps.
    const slashIdx = value.indexOf('\\')

    if (slashIdx > 0) {
      value = value.slice(0, slashIdx)
    }

    return value.replace(/[),.;\]}]+$/, '')
  }

  if (WIN_PATH_RE.test(value)) {
    const escapedQuoteIdx = value.search(/\\["']/)

    if (escapedQuoteIdx > 0) {
      value = value.slice(0, escapedQuoteIdx)
    }

    const isUnc = value.startsWith('\\\\')
    const collapsed = isUnc ? `\\\\${value.slice(2).replace(/\\\\+/g, '\\')}` : value.replace(/\\\\+/g, '\\')

    return collapsed.replace(/[),.;\]}]+$/, '').replace(/\\+$/, '')
  }

  // POSIX / relative / file:// paths: stop before JSON escapes (`\"`, `\n`, `\t`, `\\`).
  const jsonEscapeIdx = value.search(/\\(?:["'nrt\\]|$)/)

  if (jsonEscapeIdx > 0) {
    value = value.slice(0, jsonEscapeIdx)
  }

  return value.replace(/[),.;\]}\\]+$/, '')
}

function parseMaybeJson(value: string): unknown {
  if (!value.trim()) {
    return null
  }

  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function looksLikePathOrUrl(value: string): boolean {
  return (
    value.startsWith('http://') ||
    value.startsWith('https://') ||
    value.startsWith('file://') ||
    value.startsWith('data:image/') ||
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/') ||
    WIN_PATH_RE.test(value)
  )
}

function looksLikeArtifact(value: string): boolean {
  if (/^(?:https?:\/\/|data:image\/)/.test(value)) {
    return true
  }

  if (looksLikePathOrUrl(value) && (IMAGE_EXT_RE.test(value) || FILE_EXT_RE.test(value))) {
    return true
  }

  return (value.startsWith('/') || WIN_PATH_RE.test(value)) && value.includes('.')
}

function artifactKind(value: string): ArtifactKind {
  if (value.startsWith('data:image/') || IMAGE_EXT_RE.test(value)) {
    return 'image'
  }

  if (value.startsWith('//')) {
    return 'link'
  }

  if (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/') ||
    value.startsWith('file://') ||
    WIN_PATH_RE.test(value)
  ) {
    return 'file'
  }

  return 'link'
}

function artifactHref(value: string): string {
  if (value.startsWith('//')) {
    return `https:${value}`
  }

  if (value.startsWith('http://') || value.startsWith('https://') || value.startsWith('data:')) {
    return value
  }

  if (value.startsWith('file://') || value.startsWith('/') || WIN_PATH_RE.test(value)) {
    return mediaExternalUrl(value)
  }

  return value
}

export function artifactThumbnailUrl(value: string, thumbWidth = 480): string {
  const url = new URL(mediaStreamUrl(value))
  url.searchParams.set('thumb', String(thumbWidth))

  return url.toString()
}

export function artifactImageSrcSync(value: string, href = artifactHref(value)): null | string {
  if (/^(?:https?:|data:|\/\/)/i.test(value)) {
    return href
  }

  if (typeof window !== 'undefined' && window.hermesDesktop) {
    if (isRemoteGateway()) {
      return null
    }

    return artifactThumbnailUrl(value, 480)
  }

  return href
}

export async function artifactImageSrc(value: string, href = artifactHref(value)): Promise<string> {
  const syncSrc = artifactImageSrcSync(value, href)

  if (syncSrc !== null) {
    return syncSrc
  }

  if (typeof window !== 'undefined' && window.hermesDesktop) {
    return resolveMediaDisplaySrc(value)
  }

  return href
}

export function normalizeApiArtifact(item: ArtifactApiItem): ArtifactRecord | null {
  const value = normalizeValue(item.value || '')

  if (!value) {
    return null
  }

  const sessionId = item.session_id || item.sessionId || ''
  const sessionTitle = item.session_title?.trim() || item.sessionTitle?.trim() || fallbackSessionTitle()
  const rawTimestamp = typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? item.timestamp : Date.now()
  const timestamp = rawTimestamp > 0 && rawTimestamp < 1_000_000_000_000 ? rawTimestamp * 1000 : rawTimestamp

  return {
    href: item.href || artifactHref(value),
    id: item.id || `${sessionId}:${value}`,
    kind: item.kind || artifactKind(value),
    label: item.label?.trim() || artifactLabel(value),
    sessionId,
    sessionTitle,
    timestamp,
    value
  }
}

function artifactLabel(value: string): string {
  if (!WIN_PATH_RE.test(value)) {
    try {
      const url = new URL(value)
      const item = url.pathname.split('/').filter(Boolean).pop()

      return item || value
    } catch {
      // Fall through to path segment split.
    }
  }

  const parts = value.split(/[\\/]/).filter(Boolean)

  return parts.pop() || value
}

function messageText(message: SessionMessage): string {
  if (typeof message.content === 'string' && message.content.trim()) {
    return message.content
  }

  if (typeof message.text === 'string' && message.text.trim()) {
    return message.text
  }

  if (typeof message.context === 'string' && message.context.trim()) {
    return message.context
  }

  return ''
}

function collectStringValues(
  value: unknown,
  keyPath: string,
  collector: (value: string, keyPath: string) => void
): void {
  if (typeof value === 'string') {
    collector(value, keyPath)

    return
  }

  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectStringValues(entry, `${keyPath}.${index}`, collector))

    return
  }

  if (!value || typeof value !== 'object') {
    return
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    collectStringValues(child, keyPath ? `${keyPath}.${key}` : key, collector)
  }
}

function collectArtifactsFromText(text: string, pushValue: (value: string) => void): void {
  for (const match of text.matchAll(MARKDOWN_IMAGE_RE)) {
    pushValue(match[2] || '')
  }

  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const start = match.index ?? 0

    if (start > 0 && text[start - 1] === '!') {
      continue
    }

    const value = match[2] || ''

    if (looksLikeArtifact(value)) {
      pushValue(value)
    }
  }

  for (const match of text.matchAll(URL_RE)) {
    const value = match[0] || ''

    if (looksLikeArtifact(value)) {
      pushValue(value)
    }
  }

  for (const match of text.matchAll(PATH_RE)) {
    pushValue(match[2] || '')
  }
}

function collectArtifactsFromMessage(message: SessionMessage, pushValue: (value: string) => void): void {
  const text = messageText(message)
  const parsed = parseMaybeJson(text)

  // When a message body is valid JSON (tool results), inspect decoded JSON
  // string leaves instead of running regexes over raw JSON-escaped text so
  // `\"`, `\n`, `\t`, and `\\` never leak into extracted URLs or file paths.
  if (parsed === null && text) {
    collectArtifactsFromText(text, pushValue)
  }

  if (message.role !== 'tool' && !Array.isArray(message.tool_calls)) {
    return
  }

  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      collectStringValues(call, 'tool_call', (value, keyPath) => {
        const normalized = normalizeValue(value)

        if (!normalized) {
          return
        }

        if (KEY_HINT_RE.test(keyPath) && (looksLikePathOrUrl(normalized) || FILE_EXT_RE.test(normalized))) {
          pushValue(normalized)
        }
      })
    }
  }

  if (parsed !== null) {
    collectStringValues(parsed, 'tool_result', (value, keyPath) => {
      const normalized = normalizeValue(value)

      if (!normalized) {
        return
      }

      if ((KEY_HINT_RE.test(keyPath) || looksLikePathOrUrl(normalized)) && looksLikeArtifact(normalized)) {
        pushValue(normalized)
      } else {
        collectArtifactsFromText(value, pushValue)
      }
    })
  }
}

export function collectArtifactsForSession(session: SessionInfo, messages: SessionMessage[]): ArtifactRecord[] {
  const found = new Map<string, ArtifactRecord>()
  const title = artifactSessionTitle(session)

  for (const message of messages) {
    if (message.role !== 'assistant' && message.role !== 'tool') {
      continue
    }

    collectArtifactsFromMessage(message, candidate => {
      const value = normalizeValue(candidate)

      if (!value || !looksLikeArtifact(value)) {
        return
      }

      const key = `${session.id}:${value}`

      if (found.has(key)) {
        return
      }

      found.set(key, {
        id: key,
        kind: artifactKind(value),
        value,
        href: artifactHref(value),
        label: artifactLabel(value),
        sessionId: session.id,
        sessionTitle: title,
        timestamp: message.timestamp || session.last_active || session.started_at || Date.now()
      })
    })
  }

  return Array.from(found.values())
}
