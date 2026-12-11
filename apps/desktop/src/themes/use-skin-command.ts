import { useCallback } from 'react'

import { getRuntimeI18nLocale } from '@/i18n/runtime'

import { useTheme } from './context'

// Old names land on a shipped theme so muscle memory works. `gold`/`hermes`
// only ever meant the classic gold look, so they reach Classic Hermes; `default`
// stays Nous because it is also the stock config value, which Desktop reads as
// "the Desktop default" everywhere else (boot, backend sync, setTheme).
const ALIASES: Record<string, string> = {
  ares: 'ember',
  default: 'nous',
  gold: 'classic',
  hermes: 'classic',
  'nous-light': 'nous'
}

export function useSkinCommand() {
  const { availableThemes, setTheme, themeName } = useTheme()

  return useCallback(
    (rawArg: string) => {
      const locale = getRuntimeI18nLocale()
      const isZh = locale === 'zh'
      const isZhHant = locale === 'zh-hant'
      const arg = rawArg.trim()

      if (!availableThemes.length) {
        return isZh
          ? '没有可用的桌面主题。'
          : isZhHant
            ? '沒有可用的桌面主題。'
            : 'No desktop themes are available.'
      }

      const activeIndex = Math.max(
        0,
        availableThemes.findIndex(t => t.name === themeName)
      )

      if (!arg || arg === 'next') {
        const next = availableThemes[(activeIndex + 1) % availableThemes.length]
        setTheme(next.name)

        return isZh
          ? `桌面主题已切换为 ${next.label}。`
          : isZhHant
            ? `桌面主題已切換為 ${next.label}。`
            : `Desktop theme switched to ${next.label}.`
      }

      if (arg === 'list' || arg === 'ls' || arg === 'status') {
        const rows = availableThemes.map(t => `${t.name === themeName ? '*' : ' '} ${t.name.padEnd(10)} ${t.label}`)

        return [
          isZh ? '桌面主题：' : isZhHant ? '桌面主題：' : 'Desktop themes:',
          ...rows,
          '',
          isZh
            ? '使用 /skin <name> 切换，或直接输入 /skin 轮换。'
            : isZhHant
              ? '使用 /skin <name> 切換，或直接輸入 /skin 輪換。'
              : 'Use /skin <name>, or /skin to cycle.'
        ].join('\n')
      }

      const normalized = arg.toLowerCase()
      const targetName = ALIASES[normalized] || normalized

      const target = availableThemes.find(
        t => t.name.toLowerCase() === targetName || t.label.toLowerCase() === normalized
      )

      if (!target) {
        const available = availableThemes.map(t => t.name).join(', ')

        return isZh
          ? `未知桌面主题：${arg}\n可用主题：${available}`
          : isZhHant
            ? `未知桌面主題：${arg}\n可用主題：${available}`
            : `Unknown desktop theme: ${arg}\nAvailable: ${available}`
      }

      setTheme(target.name)

      return isZh
        ? `桌面主题已切换为 ${target.label}。`
        : isZhHant
          ? `桌面主題已切換為 ${target.label}。`
          : `Desktop theme switched to ${target.label}.`
    },
    [availableThemes, setTheme, themeName]
  )
}
