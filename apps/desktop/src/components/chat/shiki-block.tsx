'use client'

/**
 * The ONLY static importer of `shiki-core` (and through it `shiki/core` +
 * JS regex engine). Every consumer reaches this module through
 * `React.lazy(() => import('./shiki-block'))` — see `LazyShiki` in
 * shiki-highlighter.tsx — so the shiki chunk stays entirely off the
 * cold-start path and loads on the first highlighted code block instead.
 *
 * Do NOT import this module statically from anything the entry graph
 * reaches, or the chunk moves back into boot.
 */
import type { CSSProperties, ElementType } from 'react'
import type { ShikiTransformer } from 'shiki/core'

import { type CoreShikiThemePair, useCoreShikiHighlighter } from '@/components/chat/shiki-core'
import { cn } from '@/lib/utils'

export interface ShikiBlockProps {
  addDefaultStyles?: boolean
  as?: ElementType
  children?: string
  className?: string
  colorReplacements?: Record<string, Record<string, string>>
  defaultColor?: string | false
  delay?: number
  language?: string
  showLanguage?: boolean
  style?: CSSProperties
  theme: string | CoreShikiThemePair
  transformers?: ShikiTransformer[]
}

export default function ShikiBlock({
  addDefaultStyles = true,
  as: Element = 'pre',
  children = '',
  className,
  colorReplacements,
  defaultColor,
  delay,
  language,
  showLanguage = false,
  style,
  theme,
  transformers
}: ShikiBlockProps) {
  const code = String(children ?? '')
  const displayLanguageId = language?.trim() || null
  const highlighted = useCoreShikiHighlighter(code, language, theme, {
    colorReplacements,
    defaultColor,
    delay,
    transformers
  })

  return (
    <Element
      className={cn('rs-root not-prose', addDefaultStyles && 'rs-default-styles', className)}
      data-testid="shiki-container"
      style={style}
    >
      {showLanguage && displayLanguageId ? <span className="rs-language-label">{displayLanguageId}</span> : null}
      {highlighted ?? <code className="block whitespace-pre">{code}</code>}
    </Element>
  )
}
