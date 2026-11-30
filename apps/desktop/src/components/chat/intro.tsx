import { type CSSProperties, useState } from 'react'

import { requestComposerInsert } from '@/app/chat/composer/focus'
import { useComposerScope } from '@/app/chat/composer/scope'
import { Codicon, type CodiconProps } from '@/components/ui/codicon'
import { type Locale, type Translations, useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { capitalize, normalize } from '@/lib/text'

import introCopyJsonl from './intro-copy.jsonl?raw'

type IntroCopy = {
  headline: string
  body: string
}

type IntroCopyRecord = IntroCopy & {
  personality: string
}

export type IntroProps = {
  personality?: string
  seed?: number
}

const NEUTRAL_PERSONALITIES = new Set(['', 'default', 'none', 'neutral'])
const QUICK_STARTER_ICONS: readonly CodiconProps['name'][] = ['folder-opened', 'bug', 'terminal', 'sparkle']

function normalizeKey(value?: string): string {
  return normalize(value)
}

function titleize(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(capitalize)
    .join(' ')
}

function isIntroCopyRecord(value: unknown): value is IntroCopyRecord {
  if (!value || typeof value !== 'object') {
    return false
  }

  const record = value as Record<string, unknown>

  return (
    typeof record.personality === 'string' &&
    typeof record.headline === 'string' &&
    typeof record.body === 'string' &&
    Boolean(record.personality.trim()) &&
    Boolean(record.headline.trim()) &&
    Boolean(record.body.trim())
  )
}

function parseIntroCopy(raw: string): Record<string, IntroCopy[]> {
  const byPersonality: Record<string, IntroCopy[]> = {}

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()

    if (!trimmed) {
      continue
    }

    try {
      const parsed: unknown = JSON.parse(trimmed)

      if (!isIntroCopyRecord(parsed)) {
        continue
      }

      const key = normalizeKey(parsed.personality)
      byPersonality[key] ??= []
      byPersonality[key].push({
        headline: parsed.headline.trim(),
        body: parsed.body.trim()
      })
    } catch {
      // Bad generated copy should not break the whole desktop app.
    }
  }

  return byPersonality
}

const INTRO_COPY_BY_PERSONALITY = parseIntroCopy(introCopyJsonl)

function fallbackCopyForPersonality(
  personalityKey: string,
  introCopy: Translations['chatExtras']['intro'],
  useEnglishJsonl: boolean
): readonly IntroCopy[] {
  if (NEUTRAL_PERSONALITIES.has(personalityKey)) {
    if (useEnglishJsonl) {
      return INTRO_COPY_BY_PERSONALITY.none || INTRO_COPY_BY_PERSONALITY.default || introCopy.fallbackPairs
    }

    return introCopy.fallbackPairs
  }

  const label = titleize(personalityKey)

  return introCopy.personalityTemplates.map(template => ({
    headline: template.headline(label),
    body: template.body(label)
  }))
}

function pickCopy(copies: readonly IntroCopy[], fallback: IntroCopy, seed = 0): IntroCopy {
  return copies[Math.abs(seed) % copies.length] || fallback
}

const WORDMARK = 'HERMES AGENT'

function resolveCopy(
  locale: Locale,
  introCopy: Translations['chatExtras']['intro'],
  personality?: string,
  seed?: number
): IntroCopy {
  const personalityKey = normalizeKey(personality)
  const useEnglishJsonl = locale === 'en'

  const copies =
    useEnglishJsonl && INTRO_COPY_BY_PERSONALITY[personalityKey]
      ? INTRO_COPY_BY_PERSONALITY[personalityKey]
      : fallbackCopyForPersonality(personalityKey, introCopy, useEnglishJsonl)

  return pickCopy(copies, introCopy.fallbackPairs[0], seed)
}

export function Intro({ personality, seed }: IntroProps) {
  const { locale, t } = useI18n()
  const { target } = useComposerScope()
  const [mountSeed] = useState(() => Math.floor(Math.random() * 100000))
  const introCopy = t.chatExtras.intro

  const copy = resolveCopy(locale, introCopy, personality, mountSeed + (seed ?? 0))
  const starters = introCopy.quickStarters.map((starter, index) => ({
    ...starter,
    icon: QUICK_STARTER_ICONS[index] ?? 'sparkle'
  }))

  return (
    <div
      className="pointer-events-none flex w-full min-w-0 flex-col items-center justify-center px-0.5 py-6 text-center text-muted-foreground sm:px-6 lg:px-8"
      data-slot="aui_intro"
    >
      <div className="w-full min-w-0">
        <p
          aria-label={WORDMARK}
          className="fit-text mx-auto mb-2.5 w-[min(calc(100%-1rem),34rem)] font-['Collapse'] font-bold uppercase leading-[0.92] tracking-[0.08em] text-midground mix-blend-plus-lighter dark:text-foreground/90"
          style={{ '--fit-min': '2.5rem' } as CSSProperties}
        >
          <span>
            <span>{WORDMARK}</span>
          </span>
          <span aria-hidden="true">{WORDMARK}</span>
        </p>

        <p className="m-0 text-center text-sm leading-relaxed tracking-tight text-(--ui-text-secondary)/85">
          {copy.body}
        </p>

        <div className="pointer-events-auto mx-auto mt-5 flex max-w-[38rem] flex-wrap items-center justify-center gap-2">
          {starters.map(starter => (
            <button
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-(--ui-stroke-tertiary)/75 bg-(--ui-bg-tertiary)/50 px-3 py-1.5 text-xs font-medium text-(--ui-text-secondary) transition-all duration-150 hover:-translate-y-0.5 hover:border-(--ui-stroke-secondary) hover:bg-(--chrome-action-hover) hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:translate-y-0"
              key={starter.label}
              onClick={() => {
                triggerHaptic('selection')
                requestComposerInsert(starter.prompt, { mode: 'inline', target })
              }}
              type="button"
            >
              <Codicon className="shrink-0 opacity-75" name={starter.icon} size="0.8125rem" />
              <span>{starter.label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
