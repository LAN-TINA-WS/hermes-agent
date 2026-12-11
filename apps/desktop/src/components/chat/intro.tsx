import { useState } from 'react'

import { useI18n } from '@/i18n'
import { capitalize, normalize } from '@/lib/text'

import introCopyJsonl from './intro-copy.jsonl?raw'
import { Wing } from './wing'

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

const FALLBACK_COPY: IntroCopy[] = [
  {
    headline: 'What are we moving today?',
    body: "Send a bug, branch, plan, or rough idea. I'll inspect the repo and turn it into the next concrete step."
  },
  {
    headline: "What's on your mind?",
    body: "Bring the code, question, or stuck part. I'll read the room before making changes."
  },
  {
    headline: 'What should Hermes look at?',
    body: "Send the task, failing path, or half-formed plan. I'll help turn it into action."
  },
  {
    headline: 'Where should we start?',
    body: "Bring the problem, goal, or file. I'll inspect first and keep the next step concrete."
  },
  {
    headline: 'What needs attention?',
    body: "Send the context you have. I'll help sort it into a plan or a fix."
  }
]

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

const FALLBACK_COPY_ZH: IntroCopy[] = [
  {
    headline: '今天我们推进什么？',
    body: '发来一个错误、分支、计划或初步想法。我会先检查仓库，再把它变成下一步具体行动。'
  },
  {
    headline: '你在想什么？',
    body: '把代码、问题或卡住的地方带过来。动手改动之前，我会先摸清全局。'
  },
  {
    headline: '需要 Hermes 查看什么？',
    body: '发来任务、失败路径或半成品计划。我会帮你把它落地执行。'
  },
  {
    headline: '我们从哪里开始？',
    body: '把问题、目标或文件发过来。我会先查看现状，让下一步保持清晰具体。'
  },
  {
    headline: '有什么需要处理？',
    body: '发来你手头的上下文。我会帮你整理成计划或修复方案。'
  }
]

const FALLBACK_COPY_ZH_HANT: IntroCopy[] = [
  {
    headline: '今天我們要推進什麼？',
    body: '傳來錯誤、分支、計畫或初步想法。我會先檢查程式碼庫，再把它化為具體的下一步。'
  },
  {
    headline: '你在想什麼？',
    body: '把程式碼、問題或卡住的地方帶過來。動手修改之前，我會先了解全局。'
  },
  {
    headline: '需要 Hermes 查看什麼？',
    body: '傳來任務、失敗路徑或半成品計畫。我會幫你把它轉化為實際行動。'
  },
  {
    headline: '我們從哪裡開始？',
    body: '把問題、目標或檔案傳過來。我會先檢視現況，讓下一步具體可行。'
  },
  {
    headline: '有什麼需要處理？',
    body: '傳來你手邊的上下文。我會幫你整理成計畫或修復方案。'
  }
]

function fallbackCopyForLocale(locale?: string): IntroCopy[] {
  if (locale === 'zh') {
    return FALLBACK_COPY_ZH
  }

  if (locale === 'zh-hant') {
    return FALLBACK_COPY_ZH_HANT
  }

  return FALLBACK_COPY
}

function neutralCopy(locale?: string): IntroCopy[] {
  if (locale === 'zh' || locale === 'zh-hant') {
    return fallbackCopyForLocale(locale)
  }

  return INTRO_COPY_BY_PERSONALITY.none || INTRO_COPY_BY_PERSONALITY.default || FALLBACK_COPY
}

function fallbackCopyForPersonality(personalityKey: string, locale?: string): IntroCopy[] {
  if (NEUTRAL_PERSONALITIES.has(personalityKey)) {
    return neutralCopy(locale)
  }

  const label = titleize(personalityKey)

  if (locale === 'zh') {
    return [
      {
        headline: `${label} 模式已开启。今天要处理什么？`,
        body: '发来任务、文件或初步想法。我会用你配置的风格，立足当前仓库推进工作。'
      },
      {
        headline: `${label} 模式的 Hermes 需要查看什么？`,
        body: '发来上下文或卡住的地方。我会按照你配置的个性来配合你。'
      },
      {
        headline: `${label} 模式已就绪。`,
        body: '发来问题、文件或点子。我会遵循你配置的个性风格。'
      },
      {
        headline: `${label} 模式的 Hermes 要先攻克什么？`,
        body: '把任务丢过来就行。我会紧贴当前仓库来推进。'
      },
      {
        headline: '我们从哪里开始？',
        body: `给我上下文，我会以 ${label} 模式回复你。`
      }
    ]
  }

  if (locale === 'zh-hant') {
    return [
      {
        headline: `${label} 模式已開啟。今天要處理什麼？`,
        body: '傳來任務、檔案或初步想法。我會以你設定的風格，立足目前程式碼庫推進工作。'
      },
      {
        headline: `${label} 模式的 Hermes 需要查看什麼？`,
        body: '傳來上下文或卡住的地方。我會依你設定的個性來配合你。'
      },
      {
        headline: `${label} 模式已就緒。`,
        body: '傳來問題、檔案或點子。我會遵循你設定的個性風格。'
      },
      {
        headline: `${label} 模式的 Hermes 要先處理什麼？`,
        body: '把任務丟過來就好。我會緊貼目前程式碼庫來推進。'
      },
      {
        headline: '我們從哪裡開始？',
        body: `給我上下文，我會以 ${label} 模式回覆你。`
      }
    ]
  }

  return [
    {
      headline: `${label} mode is on. What should we work on?`,
      body: "Send the task, file, or rough idea. I'll use your configured voice and keep the work grounded in this repo."
    },
    {
      headline: `What does ${label} Hermes need to see?`,
      body: "Bring the context or the stuck part. I'll adapt to your configured personality."
    },
    {
      headline: `${label} mode is ready.`,
      body: "Send the problem, file, or idea. I'll follow the personality you've configured."
    },
    {
      headline: `What should ${label} Hermes tackle?`,
      body: "Drop the task here. I'll keep the work grounded in the repo."
    },
    {
      headline: 'Where should we begin?',
      body: `Give me the context and I'll answer in ${label} mode.`
    }
  ]
}

function pickCopy(copies: IntroCopy[], seed = 0, locale?: string): IntroCopy {
  return copies[Math.abs(seed) % copies.length] || fallbackCopyForLocale(locale)[0]
}

function resolveCopy(personality?: string, seed?: number, locale?: string): IntroCopy {
  const personalityKey = normalizeKey(personality)

  const copies = NEUTRAL_PERSONALITIES.has(personalityKey)
    ? locale === 'zh' || locale === 'zh-hant'
      ? neutralCopy(locale)
      : INTRO_COPY_BY_PERSONALITY[personalityKey] || neutralCopy(locale)
    : locale === 'zh' || locale === 'zh-hant'
      ? fallbackCopyForPersonality(personalityKey, locale)
      : INTRO_COPY_BY_PERSONALITY[personalityKey] || fallbackCopyForPersonality(personalityKey, locale)

  return pickCopy(copies, seed, locale)
}

export function Intro({ personality, seed }: IntroProps) {
  const [mountSeed] = useState(() => Math.floor(Math.random() * 100000))
  const { locale, t } = useI18n()
  const rotationSeed = mountSeed + (seed ?? 0)
  const copy = resolveCopy(personality, rotationSeed, locale)
  const key = normalizeKey(personality)

  const bodies =
    t.intro.stock[key] ?? (NEUTRAL_PERSONALITIES.has(key) ? t.intro.stock.none : t.intro.custom(personality || ''))

  const body = bodies?.[Math.abs(rotationSeed) % bodies.length] ?? copy.body

  return (
    <div
      className="pointer-events-none flex w-full min-w-0 flex-col items-center justify-center px-0.5 py-6 text-center text-muted-foreground sm:px-6 lg:px-8"
      data-slot="aui_intro"
    >
      <div className="w-full min-w-0">
        <Wing className="mb-3" />

        <p className="m-0 text-center leading-normal tracking-tight">{body}</p>
      </div>
    </div>
  )
}
