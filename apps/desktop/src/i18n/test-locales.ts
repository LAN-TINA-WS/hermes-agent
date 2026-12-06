import type { Locale, Translations } from './types'

// In production and dev builds, non-English locales are loaded on demand via
// dynamic import in `catalog.ts` so they stay out of the boot bundle.
export const PRELOADED_LOCALES: Partial<Record<Locale, Translations>> = {}
