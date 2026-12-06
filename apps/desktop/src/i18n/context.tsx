import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'

import { invalidateHermesConfig, setHermesConfigCache } from '@/app/hooks/use-config-record'
import { getHermesConfigRecord, type HermesConfigRecord, saveHermesConfig } from '@/hermes'

import { getLoadedTranslations, isLocaleLoaded, loadLocaleTranslations } from './catalog'
import { DEFAULT_LOCALE, isSupportedLocaleValue, localeConfigValue, normalizeLocale } from './languages'
import { setRuntimeI18nLocale } from './runtime'
import type { Locale, Translations } from './types'

export { LOCALE_META } from './languages'

export const LOCALE_STORAGE_KEY = 'hermes.desktop.locale.v1'

export interface I18nConfigClient {
  getConfig: () => Promise<HermesConfigRecord>
  saveConfig: (config: HermesConfigRecord) => Promise<{ ok: boolean }>
}

const defaultConfigClient: I18nConfigClient = {
  getConfig: () => {
    if (typeof window === 'undefined' || !window.hermesDesktop?.api) {
      return Promise.resolve({})
    }

    return getHermesConfigRecord()
  },
  saveConfig: async config => {
    if (typeof window === 'undefined' || !window.hermesDesktop?.api) {
      return { ok: true }
    }

    const result = await saveHermesConfig(config)

    if (result.ok) {
      setHermesConfigCache(config)
      void invalidateHermesConfig()
    }

    return result
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getConfigDisplayLanguage(config: HermesConfigRecord): unknown {
  return isRecord(config.display) ? config.display.language : undefined
}

export function withConfigDisplayLanguage(config: HermesConfigRecord, locale: Locale): HermesConfigRecord {
  const display = isRecord(config.display) ? config.display : {}

  return {
    ...config,
    display: {
      ...display,
      language: localeConfigValue(locale)
    }
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

const RTL_LOCALES = new Set<Locale>(['ar'])

function applyDocumentLocale(locale: Locale) {
  if (typeof document === 'undefined') {
    return
  }

  document.documentElement.lang = locale
  document.documentElement.dir = RTL_LOCALES.has(locale) ? 'rtl' : 'ltr'
}

export function readCachedLocale(): Locale | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY)

    return isSupportedLocaleValue(stored) ? normalizeLocale(stored) : null
  } catch {
    return null
  }
}

function writeCachedLocale(locale: Locale) {
  if (typeof window === 'undefined') {
    return
  }

  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {
    // Ignore storage quota or restricted-storage errors.
  }
}

function clearCachedLocale() {
  if (typeof window === 'undefined') {
    return
  }

  try {
    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
  } catch {
    // Ignore storage quota or restricted-storage errors.
  }
}

function resolveInitialLocale(initialLocale: unknown, useCache: boolean): { authoritative: boolean; locale: Locale } {
  if (initialLocale !== undefined) {
    return { authoritative: true, locale: normalizeLocale(initialLocale) }
  }

  if (useCache) {
    const cached = readCachedLocale()

    if (cached) {
      return { authoritative: true, locale: cached }
    }
  }

  return { authoritative: !useCache, locale: DEFAULT_LOCALE }
}

export interface I18nContextValue {
  configLoadError: Error | null
  isLoadingConfig: boolean
  isSavingLocale: boolean
  locale: Locale
  saveError: Error | null
  setLocale: (next: Locale) => Promise<void>
  t: Translations
}

const I18nContext = createContext<I18nContextValue>({
  configLoadError: null,
  isLoadingConfig: false,
  isSavingLocale: false,
  locale: DEFAULT_LOCALE,
  saveError: null,
  setLocale: async () => {},
  t: getLoadedTranslations(DEFAULT_LOCALE)
})

export interface I18nProviderProps {
  children: ReactNode
  configClient?: I18nConfigClient | null
  initialLocale?: unknown
}

export function I18nProvider({ children, configClient = defaultConfigClient, initialLocale }: I18nProviderProps) {
  const [{ authoritative: initialAuthoritative, locale: initialResolvedLocale }] = useState(() =>
    resolveInitialLocale(initialLocale, configClient != null)
  )

  const [locale, setLocaleState] = useState<Locale>(initialResolvedLocale)
  const [hasAuthoritativeLocale, setHasAuthoritativeLocale] = useState<boolean>(initialAuthoritative)
  const [isLoadingConfig, setIsLoadingConfig] = useState(false)
  const [isSavingLocale, setIsSavingLocale] = useState(false)
  const [configLoadError, setConfigLoadError] = useState<Error | null>(null)
  const [saveError, setSaveError] = useState<Error | null>(null)
  const [bundleVersion, setBundleVersion] = useState(0)
  const localeRef = useRef(locale)
  const authoritativeRef = useRef(hasAuthoritativeLocale)
  const localeSeqRef = useRef(0)

  // Ensure the active locale's lazy bundle is loaded if we mounted before it
  // arrived (e.g. direct `initialLocale` prop in production).
  useEffect(() => {
    if (isLocaleLoaded(locale)) {
      return
    }

    let cancelled = false

    void loadLocaleTranslations(locale)
      .then(() => {
        if (!cancelled) {
          setBundleVersion(v => v + 1)
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [locale])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    localeRef.current = locale
    authoritativeRef.current = hasAuthoritativeLocale
    setRuntimeI18nLocale(locale)
    applyDocumentLocale(locale)

    // Never push the unhydrated cold-start fallback ('en') to Electron before
    // persisted config hydrates; doing so transiently clobbers main-process
    // currentLocale and locale.json mid-boot.
    if (hasAuthoritativeLocale && typeof window !== 'undefined') {
      ;(window.hermesDesktop as { setLocale?: (l: string) => void } | undefined)?.setLocale?.(locale)
    }
  }, [hasAuthoritativeLocale, locale])

  useEffect(() => {
    if (!configClient) {
      return
    }

    let cancelled = false
    const startSeq = localeSeqRef.current

    setIsLoadingConfig(true)
    setConfigLoadError(null)

    configClient
      .getConfig()
      .then(async config => {
        const next = normalizeLocale(getConfigDisplayLanguage(config))
        await loadLocaleTranslations(next).catch(() => undefined)

        if (!cancelled && localeSeqRef.current === startSeq) {
          writeCachedLocale(next)
          setLocaleState(next)
          setHasAuthoritativeLocale(true)
          setBundleVersion(v => v + 1)
        }
      })
      .catch(error => {
        if (!cancelled && localeSeqRef.current === startSeq) {
          setConfigLoadError(toError(error))
          setHasAuthoritativeLocale(false)
          setLocaleState(DEFAULT_LOCALE)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingConfig(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [configClient, initialLocale])

  const setLocale = useCallback(
    async (next: Locale) => {
      const seq = (localeSeqRef.current += 1)
      const previousLocale = localeRef.current
      const previousAuthoritative = authoritativeRef.current

      setSaveError(null)

      if (!isLocaleLoaded(next)) {
        await loadLocaleTranslations(next).catch(() => undefined)

        if (seq !== localeSeqRef.current) {
          return
        }

        setBundleVersion(v => v + 1)
      }

      setLocaleState(next)
      setHasAuthoritativeLocale(true)

      if (!configClient) {
        return
      }

      writeCachedLocale(next)
      setIsSavingLocale(true)

      try {
        const latestConfig = await configClient.getConfig()

        if (seq !== localeSeqRef.current) {
          return
        }

        const updatedConfig = withConfigDisplayLanguage(latestConfig, next)
        const result = await configClient.saveConfig(updatedConfig)

        if (seq !== localeSeqRef.current) {
          return
        }

        if (!result.ok) {
          throw new Error('Failed to save language')
        }
      } catch (error) {
        if (seq !== localeSeqRef.current) {
          return
        }

        const nextError = toError(error)

        setLocaleState(previousLocale)
        setHasAuthoritativeLocale(previousAuthoritative)

        if (previousAuthoritative) {
          writeCachedLocale(previousLocale)
        } else {
          clearCachedLocale()
        }

        setSaveError(nextError)

        throw nextError
      } finally {
        if (seq === localeSeqRef.current) {
          setIsSavingLocale(false)
        }
      }
    },
    [configClient]
  )

  const value = useMemo<I18nContextValue>(
    () => ({
      configLoadError,
      isLoadingConfig,
      isSavingLocale,
      locale,
      saveError,
      setLocale,
      t: getLoadedTranslations(locale)
    }),
    // `bundleVersion` forces a fresh context value once a lazy locale bundle lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bundleVersion, configLoadError, isLoadingConfig, isSavingLocale, locale, saveError, setLocale]
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
