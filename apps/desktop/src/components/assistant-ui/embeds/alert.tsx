import { cloneElement, isValidElement, type ReactNode } from 'react'

import { useI18n } from '@/i18n'
import { AlertCircle, AlertTriangle, type IconComponent, Info, Zap } from '@/lib/icons'
import { cn } from '@/lib/utils'

export type AlertType = 'caution' | 'important' | 'note' | 'tip' | 'warning'

interface AlertStyle {
  accent: string
  icon: IconComponent
}

// GitHub's five alert kinds, mapped to our icon set + semantic palette tokens.
const ALERT_STYLES: Record<AlertType, AlertStyle> = {
  caution: { accent: 'text-(--ui-red)', icon: AlertTriangle },
  important: { accent: 'text-(--ui-purple)', icon: AlertCircle },
  note: { accent: 'text-(--ui-blue)', icon: Info },
  tip: { accent: 'text-(--ui-green)', icon: Zap },
  warning: { accent: 'text-(--ui-yellow)', icon: AlertTriangle }
}

const MARKER_RE = /^\s*\[!(note|tip|important|warning|caution)\]\s*\n?/i

function firstText(node: ReactNode): string {
  if (typeof node === 'string') {
    return node
  }

  if (typeof node === 'number') {
    return String(node)
  }

  if (Array.isArray(node)) {
    for (const child of node) {
      const text = firstText(child)

      if (text.trim()) {
        return text
      }
    }

    return ''
  }

  if (isValidElement(node)) {
    return firstText((node.props as { children?: ReactNode }).children)
  }

  return ''
}

// Remove the leading `[!TYPE]` token from the first text node that carries it,
// leaving the rest of the blockquote body intact. One-shot via the `state` flag.
function stripMarker(node: ReactNode, state: { done: boolean }): ReactNode {
  if (state.done) {
    return node
  }

  if (typeof node === 'string') {
    const replaced = node.replace(MARKER_RE, '')

    if (replaced !== node) {
      state.done = true

      return replaced
    }

    return node
  }

  if (Array.isArray(node)) {
    return node.map((child, index) => <Fragmentless key={index} node={stripMarker(child, state)} />)
  }

  if (isValidElement(node)) {
    const children = (node.props as { children?: ReactNode }).children

    if (children == null) {
      return node
    }

    return cloneElement(node, undefined, stripMarker(children, state))
  }

  return node
}

// Tiny helper so the array branch can return keyed nodes without wrapping
// strings in extra elements (React renders the raw node).
function Fragmentless({ node }: { node: ReactNode }) {
  return <>{node}</>
}

/**
 * Detect a GitHub-style alert blockquote (`> [!NOTE]`). Returns the alert kind
 * and the body with the marker stripped, or null for a plain blockquote.
 */
export function extractAlert(children: ReactNode): { body: ReactNode; type: AlertType } | null {
  const match = firstText(children).match(MARKER_RE)

  if (!match) {
    return null
  }

  return { body: stripMarker(children, { done: false }), type: match[1].toLowerCase() as AlertType }
}

export function MarkdownAlert({ children, type }: { children: ReactNode; type: AlertType }) {
  const { t } = useI18n()
  const style = ALERT_STYLES[type]
  const Icon = style.icon

  return (
    <div
      className="my-2 rounded-lg border border-(--ui-stroke-tertiary) bg-muted/25 px-3 py-2 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
      data-slot="aui_markdown-alert"
    >
      <div className={cn('mb-1 flex items-center gap-1.5 text-[0.95em] font-semibold', style.accent)}>
        <Icon className="size-4 shrink-0" />
        {t.assistantExtras.embeds.alerts[type]}
      </div>
      {children}
    </div>
  )
}
