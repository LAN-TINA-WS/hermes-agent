'use client'

import { TextMessagePartProvider, useMessagePartText } from '@assistant-ui/react'
import {
  type StreamdownTextComponents,
  StreamdownTextPrimitive,
  type SyntaxHighlighterProps,
  tailBoundedRemend
} from '@assistant-ui/react-streamdown'
import {
  type ComponentProps,
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState
} from 'react'

import { SystemDividerPill } from '@/components/assistant-ui/thread/system-message'
import { ExpandableBlock } from '@/components/chat/expandable-block'
import { PreviewAttachment } from '@/components/chat/preview-attachment'
import { chunkByLines, SyntaxHighlighter } from '@/components/chat/shiki-highlighter'
import { ZoomableImage } from '@/components/chat/zoomable-image'
import { useI18n } from '@/i18n'
import { detectArtifact } from '@/lib/artifact-detect'
import { parseSystemModelSwitch } from '@/lib/chat-messages'
import { normalizeExternalUrl, openExternalLink, PrettyLink } from '@/lib/external-link'
import type { createMemoizedMathPlugin } from '@/lib/katex-memo'
import { parseMarkdownIntoBlocksCached } from '@/lib/markdown-blocks'
import { preprocessMarkdown } from '@/lib/markdown-preprocess'
import {
  downloadGatewayMediaFile,
  isInlineMediaSrc,
  isRemoteGateway,
  mediaExternalUrl,
  mediaKind,
  mediaName,
  mediaPathFromMarkdownHref,
  resolveMediaDisplaySrc,
  resolveMediaPlaybackSrc
} from '@/lib/media'
import { previewTargetFromMarkdownHref } from '@/lib/preview-targets'
import { sessionRefFromMarkdownHref } from '@/lib/session-refs'
import { cn } from '@/lib/utils'

import { ArtifactCard } from './artifact-card'
import { SessionRefLink } from './directive-text'
import { detectEmbed, extractAlert, MarkdownAlert, RichCodeBlock, UrlEmbed } from './embeds'

// Math rendering plugin (KaTeX) is lazy-loaded only when a markdown message
// actually contains math delimiters (`$`, `\[`, `\(`, `[/math]`, `[/inline]`,
// or math/latex/tex fences). Messages without math pass the static
// `EMPTY_PLUGINS` reference so (1) the ~259 KB KaTeX chunk stays off the
// cold-start boot path and (2) Streamdown's block memoization
// (`prev.plugins === next.plugins`) is never invalidated by ephemeral object
// identities. Note that `MARKDOWN_COMPONENTS` supplies its own
// `SyntaxHighlighter` (`LazyShiki` via `shiki-core`), so `@streamdown/code` is
// unused and deliberately not loaded.
type MathPluginsObject = { math: ReturnType<typeof createMemoizedMathPlugin> }

const EMPTY_PLUGINS: Record<string, never> = {}
const MATH_DELIMITER_HINT_RE = /\$|\\[[\]()]|\[\/(?:math|inline)\]/i
const MATH_FENCE_HINT_RE = /(?:```|~~~)\s*(?:math|latex|tex)\b/i

let mathPluginsCache: MathPluginsObject | null = null
let mathPluginsPromise: Promise<MathPluginsObject> | null = null

export function mightContainMath(text: string): boolean {
  return MATH_DELIMITER_HINT_RE.test(text) || MATH_FENCE_HINT_RE.test(text)
}

function loadMathPlugins(): Promise<MathPluginsObject> {
  if (mathPluginsCache) {
    return Promise.resolve(mathPluginsCache)
  }

  if (!mathPluginsPromise) {
    mathPluginsPromise = import('@/lib/katex-memo')
      .then(({ createMemoizedMathPlugin }) => {
        mathPluginsCache = { math: createMemoizedMathPlugin({ singleDollarTextMath: true }) }

        return mathPluginsCache
      })
      .catch(error => {
        mathPluginsPromise = null
        throw error
      })
  }

  return mathPluginsPromise
}

function useMathPlugins(needsMath: boolean): MathPluginsObject | Record<string, never> {
  const [loaded, setLoaded] = useState<MathPluginsObject | null>(() => (needsMath ? mathPluginsCache : null))

  useEffect(() => {
    if (!needsMath) {
      return
    }

    if (mathPluginsCache) {
      setLoaded(mathPluginsCache)

      return
    }

    let cancelled = false

    void loadMathPlugins()
      .then(plugins => {
        if (!cancelled) {
          setLoaded(plugins)
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [needsMath])

  if (!needsMath) {
    return EMPTY_PLUGINS
  }

  return loaded ?? mathPluginsCache ?? EMPTY_PLUGINS
}

// Bounded caches for `preprocessWithTailRepair`:
// 1) Exact-string LRU avoids re-running regexes on unchanged text (re-renders,
//    turn completion, idle tiles).
// 2) Streaming-append settled-prefix cache splits off completed blank-line-
//    delimited blocks outside open code fences, display math, and reasoning
//    blocks so each streamed delta only preprocesses the active tail.
const PREPROCESS_EXACT_CACHE_MAX = 256
const preprocessExactCache = new Map<string, string>()

const PREPROCESS_APPEND_CACHE_MAX = 4
const PREPROCESS_APPEND_MIN_LENGTH = 512
const preprocessAppendCache: { processedPrefix: string; rawPrefix: string }[] = []

const PREPROCESS_FENCE_LINE_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/
const PREPROCESS_LATEX_OPEN_RE = /^([ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d+[.)])[ \t]+)?[ \t]*)\\{1,2}\[[ \t]*\r?$/
const PREPROCESS_LATEX_CLOSE_RE = /^([ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d+[.)])[ \t]+)?[ \t]*)\\{1,2}\][ \t]*\r?$/
const PREPROCESS_REASONING_OPEN_RE = /<(think|thinking|reasoning|scratchpad|analysis)>/i
const PREPROCESS_REASONING_BLOCK_RE = /<(think|thinking|reasoning|scratchpad|analysis)>[\s\S]*?<\/\1>\s*/gi
const PREPROCESS_PREVIEW_OPEN_RE = /\[(?:Preview|预览|預覽|プレビュー|معاينة):/i
const PREPROCESS_PREVIEW_MARKER_RE = /\[[^\]\n]+\]\(#preview[:/][^)]+\)/gi
const PREPROCESS_TRAILING_DOUBLE_BACKTICK_RE = /(?<!`)``[ \t]*$/
const PREPROCESS_TRAILING_BLANK_LINE_RE = /\r?\n[ \t]*\r?\n$/

function hasUnclosedReasoningTag(slice: string): boolean {
  if (!slice.includes('<')) {
    return false
  }

  return PREPROCESS_REASONING_OPEN_RE.test(slice.replace(PREPROCESS_REASONING_BLOCK_RE, ''))
}

function hasUnclosedPreviewMarker(slice: string): boolean {
  if (!PREPROCESS_PREVIEW_OPEN_RE.test(slice)) {
    return false
  }

  return PREPROCESS_PREVIEW_OPEN_RE.test(slice.replace(PREPROCESS_PREVIEW_MARKER_RE, ''))
}

function countTokenOccurrences(line: string, token: string): number {
  let count = 0
  let pos = line.indexOf(token)

  while (pos !== -1) {
    count += 1
    pos = line.indexOf(token, pos + token.length)
  }

  return count
}

function countUnescapedDoubleDollars(line: string): number {
  let count = 0
  let pos = line.indexOf('$$')

  while (pos !== -1) {
    let slashes = 0

    for (let cursor = pos - 1; cursor >= 0 && line[cursor] === '\\'; cursor -= 1) {
      slashes += 1
    }

    if (slashes % 2 === 0) {
      count += 1
    }

    pos = line.indexOf('$$', pos + 2)
  }

  return count
}

function findSafePreprocessBoundary(text: string): number {
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let inDollarMath = false
  let inLatexDisplayMath = false
  let inCustomMathTag = false
  let inCustomInlineMath = false
  let sawNonBlank = false
  let boundary = 0
  let pendingBoundary = -1
  let lastNonBlankEndedWithDoubleBacktick = false

  const len = text.length

  for (let lineStart = 0; lineStart < len;) {
    const nl = text.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? len : nl
    const line = text.slice(lineStart, lineEnd)
    const trimmed = line.trim()

    if (trimmed.length === 0) {
      if (
        sawNonBlank &&
        !inFence &&
        !inDollarMath &&
        !inLatexDisplayMath &&
        !inCustomMathTag &&
        !inCustomInlineMath &&
        !lastNonBlankEndedWithDoubleBacktick &&
        nl !== -1
      ) {
        pendingBoundary = nl + 1
      }
    } else {
      sawNonBlank = true

      if (pendingBoundary !== -1) {
        boundary = pendingBoundary
        pendingBoundary = -1
      }

      const fenceMatch = PREPROCESS_FENCE_LINE_RE.exec(line)

      if (fenceMatch) {
        const marker = fenceMatch[2]
        const info = fenceMatch[3].trim()

        if (!inFence) {
          inFence = true
          fenceChar = marker[0]
          fenceLen = marker.length
        } else if (!info && marker[0] === fenceChar && marker.length >= fenceLen) {
          inFence = false
          fenceChar = ''
          fenceLen = 0
        }
      } else if (!inFence) {
        if (inLatexDisplayMath) {
          if (PREPROCESS_LATEX_CLOSE_RE.test(line)) {
            inLatexDisplayMath = false
          }
        } else if (PREPROCESS_LATEX_OPEN_RE.test(line)) {
          inLatexDisplayMath = true
        }

        if (line.includes('[/math]') && countTokenOccurrences(line, '[/math]') % 2 === 1) {
          inCustomMathTag = !inCustomMathTag
        }

        if (line.includes('[/inline]') && countTokenOccurrences(line, '[/inline]') % 2 === 1) {
          inCustomInlineMath = !inCustomInlineMath
        }

        if (line.includes('$$') && countUnescapedDoubleDollars(line) % 2 === 1) {
          inDollarMath = !inDollarMath
        }
      }

      lastNonBlankEndedWithDoubleBacktick = !inFence && PREPROCESS_TRAILING_DOUBLE_BACKTICK_RE.test(line)
    }

    lineStart = nl === -1 ? len : nl + 1
  }

  if (boundary <= 0) {
    return 0
  }

  const prefix = text.slice(0, boundary)

  if (hasUnclosedReasoningTag(prefix) || hasUnclosedPreviewMarker(prefix)) {
    return 0
  }

  return boundary
}

function rememberPreprocessAppend(rawPrefix: string, processedPrefix: string): void {
  if (rawPrefix.length < PREPROCESS_APPEND_MIN_LENGTH) {
    return
  }

  const index = preprocessAppendCache.findIndex(entry => rawPrefix.startsWith(entry.rawPrefix))

  if (index !== -1) {
    preprocessAppendCache.splice(index, 1)
  }

  preprocessAppendCache.push({ processedPrefix, rawPrefix })

  if (preprocessAppendCache.length > PREPROCESS_APPEND_CACHE_MAX) {
    preprocessAppendCache.shift()
  }
}

// Replaces Streamdown's `parseIncompleteMarkdown` (full-text remend per
// flush) with a tail-bounded repair. Must stay module-scope so the prop
// identity is stable across renders.
function preprocessWithTailRepair(text: string): string {
  const exactHit = preprocessExactCache.get(text)

  if (exactHit !== undefined) {
    preprocessExactCache.delete(text)
    preprocessExactCache.set(text, exactHit)

    return exactHit
  }

  let result: string

  try {
    const appendEntry = preprocessAppendCache.find(
      entry => text.length > entry.rawPrefix.length && text.startsWith(entry.rawPrefix)
    )

    if (appendEntry) {
      const delta = text.slice(appendEntry.rawPrefix.length)
      const tailBoundary = findSafePreprocessBoundary(delta)

      if (tailBoundary > 0) {
        const settledDelta = delta.slice(0, tailBoundary)
        const processedDelta = preprocessMarkdown(settledDelta)

        if (PREPROCESS_TRAILING_BLANK_LINE_RE.test(processedDelta) || processedDelta.trim() === '') {
          const nextRawPrefix = appendEntry.rawPrefix + settledDelta

          const nextProcessedPrefix =
            processedDelta.trim() === '' ? appendEntry.processedPrefix : appendEntry.processedPrefix + processedDelta

          const activeTail = delta.slice(tailBoundary)

          rememberPreprocessAppend(nextRawPrefix, nextProcessedPrefix)
          result = nextProcessedPrefix + tailBoundedRemend(preprocessMarkdown(activeTail))
        } else {
          result = appendEntry.processedPrefix + tailBoundedRemend(preprocessMarkdown(delta))
        }
      } else {
        result = appendEntry.processedPrefix + tailBoundedRemend(preprocessMarkdown(delta))
      }
    } else {
      const boundary = text.length >= PREPROCESS_APPEND_MIN_LENGTH ? findSafePreprocessBoundary(text) : 0
      const rawPrefix = boundary >= PREPROCESS_APPEND_MIN_LENGTH ? text.slice(0, boundary) : ''
      const processedPrefix = rawPrefix ? preprocessMarkdown(rawPrefix) : ''

      if (processedPrefix && PREPROCESS_TRAILING_BLANK_LINE_RE.test(processedPrefix)) {
        const activeTail = text.slice(boundary)

        rememberPreprocessAppend(rawPrefix, processedPrefix)
        result = processedPrefix + tailBoundedRemend(preprocessMarkdown(activeTail))
      } else {
        result = tailBoundedRemend(preprocessMarkdown(text))
      }
    }
  } catch {
    return text
  }

  preprocessExactCache.set(text, result)

  if (preprocessExactCache.size > PREPROCESS_EXACT_CACHE_MAX) {
    preprocessExactCache.delete(preprocessExactCache.keys().next().value as string)
  }

  return result
}

function useOpenMediaFile(path: string) {
  const [openFailed, setOpenFailed] = useState(false)

  const open = () => {
    if (window.hermesDesktop && isRemoteGateway()) {
      setOpenFailed(false)
      void downloadGatewayMediaFile(path).catch(() => setOpenFailed(true))
    } else {
      openExternalLink(mediaExternalUrl(path))
    }
  }

  return { open, openFailed }
}

function OpenMediaFailedNote({ name }: { name: string }) {
  const { t } = useI18n()

  return (
    <span className="mt-1 block text-xs text-muted-foreground">
      {t.assistantExtras.markdown.fetchMediaFailed(name)}
    </span>
  )
}

function OpenMediaButton({ kind, path }: { kind: 'audio' | 'video'; path: string }) {
  const { t } = useI18n()
  const { open, openFailed } = useOpenMediaFile(path)

  return (
    <span className="block">
      <button
        className="mt-2 ref text-xs font-medium text-muted-foreground hover:text-foreground"
        onClick={open}
        type="button"
      >
        {t.assistantExtras.markdown.openMediaFile(t.assistantExtras.markdown.mediaKinds[kind])}
      </button>
      {openFailed && <OpenMediaFailedNote name={mediaName(path)} />}
    </span>
  )
}

function MediaAttachment({ path }: { path: string }) {
  const { t } = useI18n()
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  const { open, openFailed } = useOpenMediaFile(path)
  const kind = mediaKind(path)
  const name = mediaName(path)

  useEffect(() => {
    let cancelled = false
    let objectUrl = ''

    setFailed(false)
    setSrc('')

    if (kind === 'file') {
      setFailed(true)

      return () => {
        cancelled = true
      }
    }

    void resolveMediaPlaybackSrc(path)
      .then(value => {
        if (value.startsWith('blob:')) {
          objectUrl = value
        }

        if (!cancelled) {
          setSrc(value)
        } else if (objectUrl) {
          URL.revokeObjectURL(objectUrl)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true)
        }
      })

    return () => {
      cancelled = true

      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [kind, path])

  if (kind === 'image' && src) {
    return (
      <span className="block">
        <MarkdownImage alt={name} sourcePath={path} src={src} />
      </span>
    )
  }

  if (kind === 'audio' && src) {
    return (
      <span className="my-3 block max-w-md rounded-xl border border-(--ui-stroke-tertiary) bg-muted/35 p-3">
        <span className="mb-2 block truncate text-xs font-medium text-muted-foreground">{name}</span>
        <audio className="block w-full" controls onError={() => setFailed(true)} preload="metadata" src={src} />
        {failed && <OpenMediaButton kind="audio" path={path} />}
      </span>
    )
  }

  if (kind === 'video' && src) {
    return (
      <span className="my-3 block max-w-2xl rounded-xl border border-(--ui-stroke-tertiary) bg-muted/35 p-3">
        <span className="mb-2 block truncate text-xs font-medium text-muted-foreground">{name}</span>
        <video
          className="block max-h-112 w-full rounded-lg bg-black"
          controls
          onError={() => setFailed(true)}
          preload="metadata"
          src={src}
        />
        {failed && <OpenMediaButton kind="video" path={path} />}
      </span>
    )
  }

  return (
    <span className="wrap-anywhere">
      <a
        className="ref wrap-anywhere"
        href="#"
        onClick={event => {
          event.preventDefault()
          open()
        }}
      >
        {failed ? t.assistantExtras.markdown.openItem(name) : t.assistantExtras.markdown.loadingItem(name)}
      </a>
      {openFailed && <OpenMediaFailedNote name={name} />}
    </span>
  )
}

function childrenToText(children: unknown): string {
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children).trim()
  }

  if (Array.isArray(children) && children.every(c => typeof c === 'string' || typeof c === 'number')) {
    return children.join('').trim()
  }

  return ''
}

function MarkdownLink({ children, className, href, ...props }: ComponentProps<'a'>) {
  const mediaPath = mediaPathFromMarkdownHref(href)

  if (mediaPath) {
    return <MediaAttachment path={mediaPath} />
  }

  const previewTarget = previewTargetFromMarkdownHref(href)

  if (previewTarget) {
    return <PreviewAttachment source="explicit-link" target={previewTarget} />
  }

  const sessionRef = sessionRefFromMarkdownHref(href)

  if (sessionRef) {
    return <SessionRefLink value={sessionRef} />
  }

  if (href?.startsWith('#')) {
    const { onClick, ...rest } = props

    return (
      <a
        className={cn('ref wrap-anywhere', className)}
        href={href}
        onClick={event => {
          onClick?.(event)
          event.preventDefault()
          const rawId = href.slice(1)

          if (!rawId) {
            return
          }

          let targetEl = document.getElementById(rawId)

          if (!targetEl) {
            try {
              targetEl = document.getElementById(decodeURIComponent(rawId))
            } catch {
              targetEl = null
            }
          }

          targetEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        }}
        {...rest}
      >
        {children}
      </a>
    )
  }

  const target = href ? normalizeExternalUrl(href) : href

  if (!target || !/^https?:\/\//i.test(target)) {
    return (
      <a
        className={cn('ref wrap-anywhere', className)}
        href={href}
        rel="noopener noreferrer"
        target="_blank"
        {...props}
      >
        {children}
      </a>
    )
  }

  const text = childrenToText(children)

  // Bare autolink → inline rich embed when a provider matches. Labeled links
  // (`[watch](url)`) stay plain. Desktop only (webview / iframe renderers).
  if (window.hermesDesktop && text && normalizeExternalUrl(text) === target) {
    const embed = detectEmbed(target)

    if (embed) {
      return <UrlEmbed descriptor={embed} />
    }
  }

  const fallbackLabel = text && normalizeExternalUrl(text) !== target ? text : undefined

  return (
    <PrettyLink className={cn('wrap-anywhere', className)} fallbackLabel={fallbackLabel} href={target} {...props} />
  )
}

// Generated/inline media often arrives as image markdown — `![clip](clip.mp4)`.
// A raw <img> with a video/audio source renders a broken-image icon (the file is
// valid, the browser just can't paint it as an image), so route those sources to
// MediaAttachment, which picks the right <video>/<audio> element (streaming
// protocol + open-externally fallback) by media kind. Detection is
// extension-based via mediaKind(); an extension-less/data/blob video URL still
// resolves to 'file' and falls through to the image path as before.
//
// This is split from the image path because that path is built on hooks: a
// conditional return inside it would have to sit after every hook call, which
// would still fire an image resolve for media we never render as an image.
export interface MarkdownImageProps extends ComponentProps<'img'> {
  sourcePath?: string
}

export function MarkdownImage(props: MarkdownImageProps) {
  const rawSrc = typeof props.src === 'string' ? props.src : ''
  const pathForKind = props.sourcePath || rawSrc
  const kind = pathForKind ? mediaKind(pathForKind) : 'file'

  if (!props.sourcePath && (kind === 'video' || kind === 'audio')) {
    return <MediaAttachment path={rawSrc} />
  }

  return <MarkdownImageContent {...props} />
}

function isResolvedMediaSrc(src: string): boolean {
  return isInlineMediaSrc(src) || /^(?:blob|hermes-media):/i.test(src)
}

function MarkdownImageContent({ className, sourcePath, src, alt, ...props }: MarkdownImageProps) {
  const { t } = useI18n()
  const rawSrc = typeof src === 'string' ? src : ''
  const originalPath = sourcePath || rawSrc
  const [resolvedSrc, setResolvedSrc] = useState(() => (rawSrc && isResolvedMediaSrc(rawSrc) ? rawSrc : ''))
  const [failed, setFailed] = useState(false)
  const { open, openFailed } = useOpenMediaFile(originalPath)
  const name = mediaName(originalPath || String(alt || t.assistantExtras.markdown.imageFallback))

  useEffect(() => {
    let cancelled = false

    setFailed(false)
    setResolvedSrc(rawSrc && isResolvedMediaSrc(rawSrc) ? rawSrc : '')

    if (!rawSrc || isResolvedMediaSrc(rawSrc)) {
      return () => {
        cancelled = true
      }
    }

    void resolveMediaDisplaySrc(rawSrc)
      .then(value => {
        if (!cancelled) {
          setResolvedSrc(value)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true)
        }
      })

    return () => {
      cancelled = true
    }
  }, [rawSrc])

  if (!rawSrc) {
    return null
  }

  if (failed) {
    return (
      <span className="my-2 block text-sm text-muted-foreground">
        {t.assistantExtras.markdown.loadImageFailed(name)}{' '}
        <button className="ref font-medium text-foreground" onClick={open} type="button">
          {t.assistantExtras.markdown.openImage}
        </button>
        {openFailed && <OpenMediaFailedNote name={name} />}
      </span>
    )
  }

  if (!resolvedSrc) {
    return (
      <span className="my-2 block text-sm text-muted-foreground">{t.assistantExtras.markdown.loadingItem(name)}</span>
    )
  }

  // The width cap belongs on the container, not the <img>: a percentage
  // max-width resolves to none while the container measures its fit-content
  // width, so the box overshoots the rendered image and strands the download
  // button — which anchors to the container — out in the margin.
  return (
    <ZoomableImage
      alt={alt}
      className={cn(
        'm-0 block h-auto w-auto max-h-(--image-preview-height) max-w-full rounded-lg object-contain shadow-[0_0.0625rem_0.125rem_color-mix(in_srgb,#000_4%,transparent),0_0.625rem_1.5rem_color-mix(in_srgb,#000_5%,transparent)]',
        className
      )}
      containerClassName="my-2 block w-fit max-w-[min(100%,var(--image-preview-max-width))]"
      filePath={originalPath && !isInlineMediaSrc(originalPath) ? originalPath : undefined}
      slot="aui_markdown-image"
      src={resolvedSrc}
      {...props}
      onError={event => {
        props.onError?.(event)
        setFailed(true)
      }}
    />
  )
}

interface MarkdownTextSurfaceProps {
  containerClassName?: string
  containerProps?: ComponentProps<'div'>
  defer?: boolean
  /** Disable artifact-card promotion for fenced blocks (reasoning text — a
   *  model's scratchpad draft must not register artifact versions). */
  disableArtifacts?: boolean
}

// Headings shrink to chat scale rather than the prose default (h1≈xl). Kept
// table-driven so adding/tweaking levels is one row.
const HEADING_SIZES: Record<'h1' | 'h2' | 'h3' | 'h4', string> = {
  h1: 'text-[1.4em] tracking-tight',
  h2: 'text-[1.22em] tracking-tight',
  h3: 'text-[1.08em]',
  h4: 'text-[1em]'
}

const MARKDOWN_CONTAINER_CLASS_NAME = cn(
  'aui-md prose w-full max-w-none overflow-hidden text-[length:var(--conversation-text-font-size)] leading-(--dt-line-height) text-foreground',
  'prose-p:leading-(--dt-line-height) prose-li:leading-(--dt-line-height)',
  'prose-headings:text-foreground prose-strong:text-foreground',
  'prose-a:break-words prose-p:[overflow-wrap:anywhere]',
  'prose-li:marker:text-muted-foreground/70',
  'prose-code:rounded-[0.25rem] prose-code:px-[0.1875rem] prose-code:py-px prose-code:font-mono prose-code:text-[0.9em] prose-code:font-normal prose-code:before:content-none prose-code:after:content-none',
  '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&>*+*]:mt-(--paragraph-gap)'
)

const MAX_MARKDOWN_CHARS = 200_000

function HugeTextFallback({ containerClassName, text }: { containerClassName?: string; text: string }) {
  const chunks = useMemo(() => chunkByLines(text, 200), [text])

  return (
    <div
      className={cn(
        'aui-md w-full max-w-none overflow-hidden rounded-[0.625rem] border border-(--ui-stroke-tertiary) font-mono text-[0.7rem] leading-relaxed text-foreground/90',
        containerClassName
      )}
    >
      <ExpandableBlock className="p-2">
        {chunks.map((chunk, index) => (
          <div
            className="[content-visibility:auto]"
            key={index}
            style={{ containIntrinsicSize: `auto ${chunk.lines * 16}px` }}
          >
            {chunk.text}
          </div>
        ))}
      </ExpandableBlock>
    </div>
  )
}

// Streaming state + artifact gating flow through context to the code-card
// wrapper ONLY so `MARKDOWN_COMPONENTS` stays referentially identical forever:
// flipping `isStreaming: true -> false` at turn completion updates code blocks
// in place instead of unmounting/remounting every heading, paragraph, list,
// table, and code card in the message.
const MarkdownStreamContext = createContext({ disableArtifacts: false, isStreaming: false })

function MarkdownSyntaxHighlighter(props: SyntaxHighlighterProps) {
  const { disableArtifacts, isStreaming } = useContext(MarkdownStreamContext)
  const artifact = disableArtifacts ? null : detectArtifact(props.language, props.code)

  if (artifact) {
    return <ArtifactCard code={props.code} detection={artifact} streaming={isStreaming} />
  }

  return (
    <RichCodeBlock
      code={props.code}
      fallback={<SyntaxHighlighter {...props} defer={isStreaming} />}
      language={props.language}
      streaming={isStreaming}
    />
  )
}

function extractPlainParagraphText(children: ReactNode): string | null {
  if (typeof children === 'string') {
    return children
  }

  if (Array.isArray(children) && children.every(child => typeof child === 'string')) {
    return children.join('')
  }

  return null
}

function MarkdownParagraph({ children, className, ...props }: ComponentProps<'p'>) {
  const { t } = useI18n()
  const raw = extractPlainParagraphText(children)
  const modelSwitch = raw?.trimStart().startsWith('[System:') ? parseSystemModelSwitch(raw) : null

  if (modelSwitch) {
    const cleanModel = modelSwitch.model.replace(/^[^/]+\//, '')
    const detail = modelSwitch.provider ? `${modelSwitch.provider} · ${cleanModel}` : cleanModel

    return <SystemDividerPill detail={detail} icon="arrow-swap" label={t.ui.systemMessage.modelChanged} />
  }

  return (
    // Vertical rhythm is owned by styles.css (`--paragraph-gap`), which
    // must out-specify Tailwind Typography's `prose` margins — so no
    // `my-*` here on purpose.
    <p className={cn('wrap-anywhere leading-(--dt-line-height)', className)} {...props}>
      {children}
    </p>
  )
}

const MARKDOWN_COMPONENTS: StreamdownTextComponents = {
  h1: ({ className, ...props }: ComponentProps<'h1'>) => (
    <h1 className={cn('my-1 font-semibold', HEADING_SIZES.h1, className)} {...props} />
  ),
  h2: ({ className, ...props }: ComponentProps<'h2'>) => (
    <h2 className={cn('my-1 font-semibold', HEADING_SIZES.h2, className)} {...props} />
  ),
  h3: ({ className, ...props }: ComponentProps<'h3'>) => (
    <h3 className={cn('my-1 font-semibold', HEADING_SIZES.h3, className)} {...props} />
  ),
  h4: ({ className, ...props }: ComponentProps<'h4'>) => (
    <h4 className={cn('my-1 font-semibold', HEADING_SIZES.h4, className)} {...props} />
  ),
  p: MarkdownParagraph,
  a: MarkdownLink,
  // Inline code must not vote when an ancestor resolves `dir="auto"`
  // (HTML's algorithm skips descendants that carry their own dir),
  // mirroring the CSS isolate that already keeps it out of the
  // plaintext scan. Fenced code never reaches this override; it goes
  // through the code plugin's CodeCard path.
  inlineCode: ({ className, ...props }: ComponentProps<'code'>) => <code className={className} dir="ltr" {...props} />,
  hr: (_props: ComponentProps<'hr'>) => <hr className="my-5 border-0 border-t border-(--ui-stroke-tertiary)/75" />,
  // Lists and blockquotes have chrome that sits *beside* the text
  // (markers, the quote border), and that side is driven by the CSS
  // `direction` of the box, which `unicode-bidi: plaintext` never
  // touches — an RTL list otherwise renders its numbers stranded at
  // the far left. `dir="auto"` lets the browser resolve the box
  // direction from content; the plaintext rules in styles.css keep
  // owning per-line text direction. Inline code carries `dir="ltr"`
  // (see the `code` override) so it doesn't vote here either, same
  // contract as the CSS isolate.
  // A `> [!NOTE]`/`[!WARNING]`/... blockquote renders as a GFM alert
  // callout; everything else stays a plain quote.
  blockquote: ({ children, className, ...props }: ComponentProps<'blockquote'>) => {
    const alert = extractAlert(children)

    if (alert) {
      return <MarkdownAlert type={alert.type}>{alert.body}</MarkdownAlert>
    }

    return (
      <blockquote
        className={cn('border-s-2 border-(--ui-stroke-tertiary) ps-3 text-muted-foreground italic', className)}
        dir="auto"
        {...props}
      >
        {children}
      </blockquote>
    )
  },
  ul: ({ className, ...props }: ComponentProps<'ul'>) => (
    <ul className={cn('my-1 gap-0', className)} dir="auto" {...props} />
  ),
  ol: ({ className, ...props }: ComponentProps<'ol'>) => (
    <ol className={cn('my-1 gap-0', className)} dir="auto" {...props} />
  ),
  li: ({ className, ...props }: ComponentProps<'li'>) => (
    <li className={cn('leading-(--dt-line-height)', className)} {...props} />
  ),
  table: ({ className, ...props }: ComponentProps<'table'>) => (
    <div className="aui-md-table my-2 max-w-full overflow-x-auto rounded-lg border border-(--ui-stroke-secondary)/80">
      <table
        className={cn(
          'm-0 w-full min-w-[18rem] border-collapse text-[0.92em] [&_tbody_tr]:border-b [&_tbody_tr]:border-(--ui-stroke-tertiary)/85 [&_tbody_tr:last-child]:border-b-0',
          className
        )}
        {...props}
      />
    </div>
  ),
  thead: ({ className, ...props }: ComponentProps<'thead'>) => (
    <thead
      className={cn(
        'm-0 border-b border-(--ui-stroke-tertiary) bg-(--ui-bg-secondary)/60 text-(--ui-text-secondary)',
        className
      )}
      {...props}
    />
  ),
  th: ({ className, ...props }: ComponentProps<'th'>) => (
    <th
      className={cn(
        'whitespace-nowrap px-2.5 py-1.5 text-left align-middle text-[0.85em] font-medium text-(--ui-text-secondary)',
        className
      )}
      {...props}
    />
  ),
  td: ({ className, ...props }: ComponentProps<'td'>) => (
    <td className={cn('px-2.5 py-1.5 align-top text-[0.92em] leading-snug tabular-nums', className)} {...props} />
  ),
  img: MarkdownImage,
  // ```mermaid / ```svg fences route to their lazy renderers; substantial
  // html/svg/code fences promote to an artifact card that opens in the
  // right rail; every other language falls back to the Shiki-highlighted
  // code block.
  SyntaxHighlighter: MarkdownSyntaxHighlighter
} as StreamdownTextComponents

function MarkdownTextSurface({
  containerClassName,
  containerProps,
  defer,
  disableArtifacts
}: MarkdownTextSurfaceProps) {
  const { status, text } = useMessagePartText()
  const isStreaming = status.type === 'running'

  // Fenced code highlighting is owned by `MARKDOWN_COMPONENTS.SyntaxHighlighter`
  // (`LazyShiki` -> `shiki-core`), so `@streamdown/code` is never loaded. KaTeX
  // is lazy-loaded only when the message contains math delimiters; non-math
  // messages keep a stable empty `plugins` reference.
  const needsMath = mightContainMath(text)
  const plugins = useMathPlugins(needsMath)

  const streamContext = useMemo(
    () => ({ disableArtifacts: Boolean(disableArtifacts), isStreaming }),
    [disableArtifacts, isStreaming]
  )

  if (text.length > MAX_MARKDOWN_CHARS) {
    return <HugeTextFallback containerClassName={containerClassName} text={text} />
  }

  return (
    <MarkdownStreamContext.Provider value={streamContext}>
      <StreamdownTextPrimitive
        components={MARKDOWN_COMPONENTS}
        containerClassName={cn(MARKDOWN_CONTAINER_CLASS_NAME, containerClassName)}
        containerProps={containerProps}
        defer={defer && isStreaming}
        lineNumbers={false}
        mode={isStreaming ? 'streaming' : 'static'}
        // Incomplete-markdown repair runs in preprocessWithTailRepair on the
        // full accumulated text; the built-in tail-bounded remend is disabled
        // because a custom parseMarkdownIntoBlocksFn is supplied, and
        // parseIncompleteMarkdown stays false to avoid a second full-text
        // remend pass.
        parseIncompleteMarkdown={false}
        parseMarkdownIntoBlocksFn={parseMarkdownIntoBlocksCached}
        plugins={plugins}
        preprocess={preprocessWithTailRepair}
      />
    </MarkdownStreamContext.Provider>
  )
}

interface MarkdownTextContentProps extends MarkdownTextSurfaceProps {
  isRunning: boolean
  text: string
}

export function MarkdownTextContent({ isRunning, text, ...surfaceProps }: MarkdownTextContentProps) {
  // No `smooth` on purpose — same as the assistant answer. `TextMessagePartProvider`
  // mints a fresh part object on every `text` change, and useSmooth resets its
  // reveal to empty whenever the part identity changes, so a smoothed reasoning
  // stream re-types from the first character on every delta (the flash). Token-
  // streaming reasoners (R1/Qwen/GLM/Claude thinking) hit it hardest; GPT-5's
  // coarse summary updates too rarely to notice. Plain append matches the answer.
  return (
    <TextMessagePartProvider isRunning={isRunning} text={text}>
      <MarkdownTextSurface defer {...surfaceProps} />
    </TextMessagePartProvider>
  )
}

const MarkdownTextImpl = () => {
  return <MarkdownTextSurface defer />
}

export const MarkdownText = memo(MarkdownTextImpl)
