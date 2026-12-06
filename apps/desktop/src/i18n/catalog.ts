import { PRELOADED_LOCALES } from '@/i18n/test-locales'

import { en } from './en'
import type { Locale, Translations } from './types'

const LOCALE_LOADERS: Record<Exclude<Locale, 'en'>, () => Promise<Translations>> = {
  ar: () => import('./ar').then(mod => mod.ar),
  ja: () => import('./ja').then(mod => mod.ja),
  zh: () => import('./zh').then(mod => mod.zh),
  'zh-hant': () => import('./zh-hant').then(mod => mod.zhHant)
}

const loadedLocales: Partial<Record<Locale, Translations>> = {
  en,
  ...PRELOADED_LOCALES
}

const inflightLoads = new Map<Locale, Promise<Translations>>()

// Live catalog view: always contains `en`, plus any locale already loaded on
// demand (or preloaded under Vitest). Unloaded non-English entries resolve to
// `en` via the fallback getter until `loadLocaleTranslations(locale)` lands.
export const TRANSLATIONS: Record<Locale, Translations> = new Proxy(loadedLocales as Record<Locale, Translations>, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && !(prop in target) && prop in LOCALE_LOADERS) {
      return en
    }

    return Reflect.get(target, prop, receiver)
  }
})

export function isLocaleLoaded(locale: Locale): boolean {
  return Boolean(loadedLocales[locale])
}

export function getLoadedTranslations(locale: Locale): Translations {
  return loadedLocales[locale] ?? en
}

export function loadLocaleTranslations(locale: Locale): Promise<Translations> {
  const existing = loadedLocales[locale]

  if (existing) {
    return Promise.resolve(existing)
  }

  if (locale === 'en') {
    return Promise.resolve(en)
  }

  let pending = inflightLoads.get(locale)

  if (!pending) {
    pending = LOCALE_LOADERS[locale]()
      .then(bundle => {
        loadedLocales[locale] = bundle
        inflightLoads.delete(locale)

        return bundle
      })
      .catch(error => {
        inflightLoads.delete(locale)
        throw error
      })
    inflightLoads.set(locale, pending)
  }

  return pending
}
