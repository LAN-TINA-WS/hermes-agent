import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'

import { getElevenLabsVoices, getHermesConfigSchema, saveHermesConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { queryClient } from '@/lib/query-client'
import { notifyError } from '@/store/notifications'
import type { HermesConfigRecord } from '@/types/hermes'

import { HERMES_CONFIG_KEY, setHermesConfigCache, useHermesConfigRecord } from '../hooks/use-config-record'
import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'

import { ConfigField } from './config-field'
import { SECTIONS } from './constants'
import { enumOptionsFor, getNested, inferFieldSchema, setNested } from './helpers'

// The curated voice keys (Settings → Voice) are the single source of which
// per-provider fields exist; both the Voice settings page and the
// Capabilities TTS panel derive from it so the two surfaces never drift.
const VOICE_KEYS = SECTIONS.find(s => s.id === 'voice')?.keys ?? []

export function voiceProviderKeys(section: 'tts' | 'stt', providerKey: string): string[] {
  const prefix = `${section}.${providerKey}.`

  return VOICE_KEYS.filter(key => key.startsWith(prefix))
}

/**
 * Inline voice/model settings for one TTS (or STT) provider, rendered inside
 * the Capabilities → toolset config panel underneath the provider's API-key
 * fields. Reads and writes the same `tts.<provider>.*` config keys as
 * Settings → Voice (shared ConfigField renderer + enum/free-input rules), with
 * the same debounced autosave through the shared config cache.
 */
export function VoiceProviderFields({ section, providerKey }: { section: 'tts' | 'stt'; providerKey: string }) {
  const { t } = useI18n()
  const keys = useMemo(() => voiceProviderKeys(section, providerKey), [section, providerKey])

  const {
    data: loadedConfig,
    dataUpdatedAt: configUpdatedAt,
    errorUpdatedAt: configErroredAt
  } = useHermesConfigRecord()

  const { data: schemaResponse } = useQuery({
    queryKey: ['hermes-config-schema'],
    queryFn: getHermesConfigSchema,
    staleTime: 5 * 60 * 1000
  })

  // Local editable draft seeded from the shared cache, resynced when another
  // tab updates the cache while we're clean, and protected by a profile-switch
  // stamp guard so Profile A's config can never overwrite Profile B.
  const [config, setConfig] = useState<HermesConfigRecord | null>(() => loadedConfig ?? null)
  const [profilePending, setProfilePending] = useState(false)
  const [profileTick, setProfileTick] = useState(0)
  const staleConfigStamp = useRef<null | number>(null)
  const staleErrorStamp = useRef<null | number>(null)
  const profileEpochRef = useRef(0)
  const seeded = useRef(Boolean(loadedConfig))
  const lastSyncedUpdatedAtRef = useRef(loadedConfig ? configUpdatedAt : 0)
  const dirtyRef = useRef(false)
  const saveVersionRef = useRef(0)
  const saveTimerRef = useRef<null | number>(null)

  const pendingSaveRef = useRef<{
    baseUpdatedAt: number
    config: HermesConfigRecord
    epoch: number
    version: number
  } | null>(null)

  const configUpdatedAtRef = useRef(configUpdatedAt)
  configUpdatedAtRef.current = configUpdatedAt
  const autosaveFailedRef = useRef(t.settings.config.autosaveFailed)
  autosaveFailedRef.current = t.settings.config.autosaveFailed

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (
      profilePending &&
      staleConfigStamp.current !== null &&
      (configUpdatedAt !== staleConfigStamp.current || configErroredAt !== staleErrorStamp.current)
    ) {
      setProfilePending(false)
      staleConfigStamp.current = null
      staleErrorStamp.current = null
    }
  }, [profilePending, configUpdatedAt, configErroredAt])

  // eslint-disable-next-line no-restricted-syntax -- one-shot config seed + clean resync, not an atom mirror
  useEffect(() => {
    if (profilePending || !loadedConfig) {
      return
    }

    if (!seeded.current || config === null) {
      seeded.current = true
      lastSyncedUpdatedAtRef.current = configUpdatedAt
      setConfig(loadedConfig)

      return
    }

    if (!dirtyRef.current && configUpdatedAt > lastSyncedUpdatedAtRef.current) {
      lastSyncedUpdatedAtRef.current = configUpdatedAt

      if (loadedConfig !== config) {
        setConfig(loadedConfig)
      }
    }
  }, [config, configUpdatedAt, loadedConfig, profilePending])

  const commitSave = (snapshot: {
    baseUpdatedAt: number
    config: HermesConfigRecord
    epoch: number
    version: number
  }) => {
    const { config: record, epoch, version: v } = snapshot

    if (pendingSaveRef.current?.version === v) {
      pendingSaveRef.current = null
    }

    void saveHermesConfig(record)
      .then(result => {
        if (profileEpochRef.current !== epoch) {
          return
        }

        if (!result.ok) {
          throw new Error(autosaveFailedRef.current)
        }

        if (saveVersionRef.current === v) {
          dirtyRef.current = false
          setHermesConfigCache(record)
        }
      })
      .catch(err => {
        if (profileEpochRef.current === epoch && saveVersionRef.current === v) {
          dirtyRef.current = false
          notifyError(err, autosaveFailedRef.current)
        }
      })
  }

  useOnProfileSwitch(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }

    pendingSaveRef.current = null
    dirtyRef.current = false
    profileEpochRef.current += 1
    seeded.current = false
    lastSyncedUpdatedAtRef.current = 0
    saveVersionRef.current = 0
    setConfig(null)
    staleConfigStamp.current = configUpdatedAt
    staleErrorStamp.current = configErroredAt
    setProfilePending(true)
    setProfileTick(tick => tick + 1)
  })

  // Flush any pending debounced autosave on unmount so leaving Capabilities
  // within the 550ms window doesn't silently drop voice edits.
  // eslint-disable-next-line no-restricted-syntax -- unmount flush ref bookkeeping, not an atom mirror
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }

      const pending = pendingSaveRef.current

      if (!pending) {
        return
      }

      const latestCacheUpdatedAt = queryClient.getQueryState(HERMES_CONFIG_KEY)?.dataUpdatedAt ?? 0

      if (latestCacheUpdatedAt <= pending.baseUpdatedAt) {
        commitSave(pending)
      } else {
        pendingSaveRef.current = null
      }
    }
  }, [])

  // ElevenLabs cloned/library voices from the live account, when available —
  // mirrors the Settings → Voice dynamic voice list.
  const [elVoices, setElVoices] = useState<string[] | null>(null)
  const [elVoiceLabels, setElVoiceLabels] = useState<Record<string, string>>({})
  const wantsElevenLabs = keys.includes('tts.elevenlabs.voice_id')

  useEffect(() => {
    if (!wantsElevenLabs) {
      return
    }

    let cancelled = false
    const epoch = profileEpochRef.current

    getElevenLabsVoices()
      .then(result => {
        if (cancelled || profileEpochRef.current !== epoch || !result.available) {
          return
        }

        setElVoices(result.voices.map(voice => voice.voice_id))
        setElVoiceLabels(Object.fromEntries(result.voices.map(voice => [voice.voice_id, voice.label])))
      })
      .catch(() => {
        if (!cancelled && profileEpochRef.current === epoch) {
          setElVoices(null)
          setElVoiceLabels({})
        }
      })

    return () => void (cancelled = true)
  }, [profileTick, wantsElevenLabs])

  if (keys.length === 0 || !config) {
    return null
  }

  const schema = schemaResponse?.fields ?? {}

  const updateConfig = (next: HermesConfigRecord) => {
    if (profilePending) {
      return
    }

    saveVersionRef.current += 1
    const v = saveVersionRef.current

    const snapshot = {
      baseUpdatedAt: configUpdatedAtRef.current,
      config: next,
      epoch: profileEpochRef.current,
      version: v
    }

    dirtyRef.current = true
    pendingSaveRef.current = snapshot
    setConfig(next)

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
    }

    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      commitSave(snapshot)
    }, 550)
  }

  return (
    <div className="grid gap-0.5 rounded-lg bg-background/55 px-2.5">
      {keys.map(key => {
        const value = getNested(config, key)
        const field = schema[key] ?? inferFieldSchema(value)
        const isElVoice = key === 'tts.elevenlabs.voice_id'

        return (
          <ConfigField
            enumOptions={enumOptionsFor(key, value, config, isElVoice ? (elVoices ?? undefined) : undefined)}
            key={key}
            onChange={next => updateConfig(setNested(config, key, next))}
            optionLabels={isElVoice ? elVoiceLabels : undefined}
            schema={field}
            schemaKey={key}
            value={value}
          />
        )
      })}
    </div>
  )
}
