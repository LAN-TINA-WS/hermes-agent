import { ar } from './ar'
import { ja } from './ja'
import type { Locale, Translations } from './types'
import { zh } from './zh'
import { zhHant } from './zh-hant'

// Aliased only under Vitest (`process.env.VITEST`) so synchronous unit tests
// that inspect `TRANSLATIONS.<locale>` or mount `<I18nProvider initialLocale="zh">`
// keep working synchronously without bundling non-English locales at boot.
export const PRELOADED_LOCALES: Partial<Record<Locale, Translations>> = {
  ar,
  ja,
  zh,
  'zh-hant': zhHant
}
