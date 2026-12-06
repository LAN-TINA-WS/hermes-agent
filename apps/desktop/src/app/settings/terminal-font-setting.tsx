import { useEffect, useRef, useState } from 'react'

import {
  normalizeTerminalFontFamily,
  resolveTerminalFontFamily,
  setTerminalFontFamilyFromConfig,
  TERMINAL_FONT_SUGGESTIONS
} from '@/app/right-sidebar/terminal/terminal-font'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { saveHermesConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { notifyError } from '@/store/notifications'
import type { HermesConfigRecord } from '@/types/hermes'

import { setHermesConfigCache, useHermesConfigRecord } from '../hooks/use-config-record'
import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'

import { getNested, setNested } from './helpers'
import { ListRow } from './primitives'

const AUTOSAVE_DELAY_MS = 550

function fontFamilyFromConfig(config: HermesConfigRecord): string {
  return normalizeTerminalFontFamily(getNested(config, 'terminal.font_family'))
}

export function TerminalFontSetting() {
  const { t } = useI18n()
  const copy = t.settings.appearance
  const { data: loadedConfig } = useHermesConfigRecord()
  // draft === null ⇔ unseeded: nothing painted yet for this profile. The
  // profile-switch handler resets it to null and records the config object
  // it was looking at (`staleConfig`) — the seed effect refuses to re-seed
  // from that same object, so the previous profile's cached record can't
  // repopulate the field; the next profile's fetch (a new object) seeds it.
  // `draft` itself is the seed marker (no ref mirroring, per the lint rule).
  const [draft, setDraft] = useState<string | null>(null)
  const [staleConfig, setStaleConfig] = useState<HermesConfigRecord | null>(null)
  const [saveVersion, setSaveVersion] = useState(0)
  const saveVersionRef = useRef(0)
  const pendingSaveRef = useRef<{ next: HermesConfigRecord; version: number } | null>(null)

  // Lexically outside every useEffect so async save callbacks and unmount
  // flushes can manage pending refs without assigning to a ref inside an effect body.
  const cancelPendingSave = () => {
    saveVersionRef.current = 0
    pendingSaveRef.current = null
  }

  const setPendingSave = (entry: { next: HermesConfigRecord; version: number } | null) => {
    pendingSaveRef.current = entry
  }

  const clearPendingSaveIfVersion = (version: number) => {
    if (pendingSaveRef.current?.version === version) {
      pendingSaveRef.current = null
    }
  }

  const takePendingSave = () => {
    const pending = pendingSaveRef.current
    pendingSaveRef.current = null

    return pending
  }

  useEffect(() => {
    if (!loadedConfig || draft !== null || loadedConfig === staleConfig) {
      return
    }

    const value = fontFamilyFromConfig(loadedConfig)
    setDraft(value)
    setTerminalFontFamilyFromConfig(value)
  }, [draft, loadedConfig, staleConfig])

  useOnProfileSwitch(() => {
    saveVersionRef.current += 1
    pendingSaveRef.current = null
    setDraft(null)
    setStaleConfig(loadedConfig ?? null)
    setSaveVersion(0)
    // Do not show the previous profile's font while the new profile loads.
    setTerminalFontFamilyFromConfig('')
  })

  // Flush any pending debounced font edit if the user closes Settings or
  // navigates away within the 550ms debounce window instead of silently
  // dropping the change.
  useEffect(
    () => () => {
      const pending = takePendingSave()

      if (!pending || saveVersionRef.current !== pending.version) {
        return
      }

      void saveHermesConfig(pending.next)
        .then(result => {
          if (result.ok) {
            setHermesConfigCache(pending.next)
          }
        })
        .catch(() => undefined)
    },
    []
  )

  useEffect(() => {
    if (draft === null || saveVersion === 0 || !loadedConfig) {
      return
    }

    const version = saveVersion
    const value = normalizeTerminalFontFamily(draft)

    // Already persisted (or a cache refresh confirmed it) — nothing to save.
    // This also terminates the effect re-run after a successful save updates
    // the shared config cache.
    if (value === fontFamilyFromConfig(loadedConfig)) {
      clearPendingSaveIfVersion(version)

      return
    }

    // The last successfully saved value IS what the shared config cache
    // holds — successful saves write it back via setHermesConfigCache, so
    // rollback re-derives from there instead of mirroring into a ref.
    const rollback = fontFamilyFromConfig(loadedConfig)
    const next = setNested(loadedConfig, 'terminal.font_family', value)
    setPendingSave({ next, version })

    const timeout = window.setTimeout(() => {
      clearPendingSaveIfVersion(version)

      void saveHermesConfig(next)
        .then(result => {
          if (!result.ok) {
            throw new Error(t.settings.config.autosaveFailed)
          }

          if (saveVersionRef.current !== version) {
            return
          }

          setHermesConfigCache(next)
        })
        .catch(error => {
          if (saveVersionRef.current !== version) {
            return
          }

          cancelPendingSave()
          setSaveVersion(0)
          setDraft(rollback)
          setTerminalFontFamilyFromConfig(rollback)
          notifyError(error, t.settings.config.autosaveFailed)
        })
    }, AUTOSAVE_DELAY_MS)

    return () => window.clearTimeout(timeout)
  }, [draft, loadedConfig, saveVersion, t.settings.config.autosaveFailed])

  const update = (value: string) => {
    saveVersionRef.current += 1
    setDraft(value)
    setSaveVersion(saveVersionRef.current)
    setTerminalFontFamilyFromConfig(value)
  }

  const value = draft ?? ''
  const previewFontFamily = resolveTerminalFontFamily(value)

  return (
    <ListRow
      below={
        <div className="mt-3 space-y-2">
          <div className="flex items-center gap-3">
            <Input
              aria-label={copy.terminalFontTitle}
              className="flex-1"
              disabled={draft === null}
              list="hermes-terminal-font-families"
              onChange={event => update(event.target.value)}
              placeholder={copy.terminalFontPlaceholder}
              value={value}
            />
            <Button disabled={!value || draft === null} onClick={() => update('')} size="inline" variant="text">
              {copy.terminalFontReset}
            </Button>
          </div>
          <datalist id="hermes-terminal-font-families">
            {TERMINAL_FONT_SUGGESTIONS.map(font => (
              <option key={font} value={font} />
            ))}
          </datalist>
          <div
            aria-label={copy.terminalFontPreview}
            className="overflow-hidden px-1 py-2 text-sm text-(--ui-text-secondary)"
            style={{ fontFamily: previewFontFamily }}
          >
            <span className="mr-2 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
              {copy.terminalFontPreview}
            </span>
            <span> ~/project git:main ❯</span>
          </div>
        </div>
      }
      description={copy.terminalFontDesc}
      title={copy.terminalFontTitle}
      wide
    />
  )
}
