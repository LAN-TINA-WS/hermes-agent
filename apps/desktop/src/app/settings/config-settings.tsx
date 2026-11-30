import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { getElevenLabsVoices, getHermesConfigSchema, saveHermesConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { queryClient } from '@/lib/query-client'
import {
  $dataUrlReadMaxMb,
  clampDataUrlReadMaxMb,
  DATA_URL_READ_DEFAULT_MAX_MB,
  DATA_URL_READ_MAX_MAX_MB,
  DATA_URL_READ_MIN_MAX_MB,
  refreshDataUrlReadMaxMb,
  setDataUrlReadMaxMb
} from '@/store/data-url-read-max'
import { $keepAwake, setKeepAwake } from '@/store/keep-awake'
import { notifyError } from '@/store/notifications'
import { repoDiscoveryPolicyFromConfig, repoDiscoveryPolicySignature, scanAndRecordRepos } from '@/store/projects'
import type { ConfigFieldSchema, HermesConfigRecord } from '@/types/hermes'

import { HERMES_CONFIG_KEY, setHermesConfigCache, useHermesConfigRecord } from '../hooks/use-config-record'
import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'
import { PanelEmpty } from '../overlays/panel'

import { ConfigField } from './config-field'
import { SECTIONS } from './constants'
import { enumOptionsFor, getNested, isExternalMemoryProvider, sectionFieldEntries, setNested } from './helpers'
import { MemoryConnect } from './memory/connect'
import { ProviderConfigPanel } from './memory/provider-config-panel'
import { ModelSettings, ModelSettingsSkeleton } from './model-settings'
import { EmptyState, ListRow, SectionHeading, SettingsContent, SettingsSkeleton, ToggleRow } from './primitives'
import { QuickEntrySettings } from './quick-entry-settings'
import { VoiceWakeSettings } from './voice-wake-settings'

// On the Voice page, only surface the sub-fields of the *selected* TTS/STT
// provider — otherwise every provider's options render at once (the "totally
// crazy" wall of ~30 fields). Top-level keys (tts.provider, stt.enabled,
// voice.*) always show; STT provider fields hide entirely when STT is off.
export function voiceFieldVisible(key: string, config: HermesConfigRecord): boolean {
  const match = /^(tts|stt)\.([^.]+)\./.exec(key)

  if (!match) {
    return true
  }

  const [, domain, provider] = match

  if (domain === 'stt' && !getNested(config, 'stt.enabled')) {
    return false
  }

  return provider === String(getNested(config, `${domain}.provider`) ?? '')
}

export function ConfigSettings({
  activeSectionId,
  onConfigSaved,
  onMainModelChanged
}: {
  activeSectionId: string
  onConfigSaved?: () => void
  onMainModelChanged?: (provider: string, model: string) => void
}) {
  const { t } = useI18n()
  const c = t.settings.config
  const keepAwake = useStore($keepAwake)

  // The editable draft is local (debounced autosave watches it), but it's seeded
  // from — and saved back through — the shared config cache, so edits are visible
  // in the MCP/model surfaces and reopening the page doesn't reload-flash.
  const {
    data: loadedConfig,
    isError: configLoadFailed,
    refetch: refetchConfig,
    dataUpdatedAt: configUpdatedAt,
    errorUpdatedAt: configErroredAt
  } = useHermesConfigRecord()

  const [config, setConfig] = useState<HermesConfigRecord | null>(() => loadedConfig ?? null)

  // True from a profile switch until the config query resettles for the new
  // profile. Mirrors McpTab's stamp guard so Profile A's stale cache can never
  // re-seed or autosave over Profile B while the refetch is in flight.
  const [profilePending, setProfilePending] = useState(false)
  const staleConfigStamp = useRef<null | number>(null)
  const staleErrorStamp = useRef<null | number>(null)
  const profileEpochRef = useRef(0)

  const {
    data: schemaResponse,
    isError: schemaFailed,
    refetch: refetchSchema
  } = useQuery({
    queryKey: ['hermes-config-schema'],
    queryFn: getHermesConfigSchema,
    staleTime: 5 * 60 * 1000
  })

  const schema = schemaResponse?.fields ?? null
  const [elevenLabsVoiceOptions, setElevenLabsVoiceOptions] = useState<string[] | null>(null)
  const [elevenLabsVoiceLabels, setElevenLabsVoiceLabels] = useState<Record<string, string>>({})
  const saveVersionRef = useRef(0)
  const dirtyRef = useRef(false)
  const saveTimerRef = useRef<null | number>(null)

  const pendingSaveRef = useRef<{
    baseUpdatedAt: number
    config: HermesConfigRecord
    epoch: number
    version: number
  } | null>(null)

  const configUpdatedAtRef = useRef(configUpdatedAt)
  configUpdatedAtRef.current = configUpdatedAt
  const onConfigSavedRef = useRef(onConfigSaved)
  onConfigSavedRef.current = onConfigSaved
  const autosaveFailedRef = useRef(c.autosaveFailed)
  autosaveFailedRef.current = c.autosaveFailed

  const savedDiscoverySignatureRef = useRef<string | undefined>(
    loadedConfig ? repoDiscoveryPolicySignature(repoDiscoveryPolicyFromConfig(loadedConfig)) : undefined
  )

  // Seed the local draft once the shared record lands, and resync whenever the
  // cache advances from another surface (e.g. ModelSettings) while not locally
  // dirty so edits never clobber sibling tabs.
  const configSeeded = useRef(Boolean(loadedConfig))
  const lastSyncedUpdatedAtRef = useRef(loadedConfig ? configUpdatedAt : 0)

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

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (profilePending || !loadedConfig) {
      return
    }

    if (!configSeeded.current || config === null) {
      configSeeded.current = true
      lastSyncedUpdatedAtRef.current = configUpdatedAt
      savedDiscoverySignatureRef.current = repoDiscoveryPolicySignature(repoDiscoveryPolicyFromConfig(loadedConfig))
      setConfig(loadedConfig)

      return
    }

    if (!dirtyRef.current && configUpdatedAt > lastSyncedUpdatedAtRef.current) {
      lastSyncedUpdatedAtRef.current = configUpdatedAt
      savedDiscoverySignatureRef.current = repoDiscoveryPolicySignature(repoDiscoveryPolicyFromConfig(loadedConfig))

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
    void (async () => {
      try {
        const result = await saveHermesConfig(record)

        if (profileEpochRef.current !== epoch) {
          return
        }

        if (!result.ok) {
          throw new Error(autosaveFailedRef.current)
        }

        // Mirror the saved record into the shared cache so MCP/model surfaces
        // reflect the edit without their own refetch. Guard on profile epoch +
        // latest version so a stale autosave can't clobber newer edits.
        if (saveVersionRef.current === v) {
          dirtyRef.current = false
          setHermesConfigCache(record)

          const discoverySignature = repoDiscoveryPolicySignature(repoDiscoveryPolicyFromConfig(record))

          if (savedDiscoverySignatureRef.current !== discoverySignature) {
            savedDiscoverySignatureRef.current = discoverySignature
            await scanAndRecordRepos(true)
          }

          if (profileEpochRef.current === epoch && saveVersionRef.current === v) {
            onConfigSavedRef.current?.()
          }
        }
      } catch (err) {
        if (profileEpochRef.current === epoch && saveVersionRef.current === v) {
          dirtyRef.current = false
          notifyError(err, autosaveFailedRef.current)
        }
      }
    })()
  }

  // A profile switch invalidates (but doesn't clear) the shared config query, so
  // the local draft would otherwise keep profile A's data and autosave it into
  // B. Cancel any pending autosave without flushing, drop the seed + draft, and
  // record the current query stamps so seeding stays blocked until B settles.
  useOnProfileSwitch(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }

    pendingSaveRef.current = null
    dirtyRef.current = false
    profileEpochRef.current += 1
    configSeeded.current = false
    lastSyncedUpdatedAtRef.current = 0
    savedDiscoverySignatureRef.current = undefined
    setConfig(null)
    saveVersionRef.current = 0
    staleConfigStamp.current = configUpdatedAt
    staleErrorStamp.current = configErroredAt
    setProfilePending(true)
  })

  // Flush any pending debounced autosave on unmount so closing Settings or
  // switching tabs inside the 550ms debounce window doesn't silently drop edits.
  // Skip if a newer cache write already superseded this edit (e.g. Import/Reset).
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

  useEffect(() => {
    if (activeSectionId !== 'voice') {
      return
    }

    let cancelled = false

    getElevenLabsVoices()
      .then(result => {
        if (cancelled || !result.available) {
          return
        }

        setElevenLabsVoiceOptions(result.voices.map(voice => voice.voice_id))
        setElevenLabsVoiceLabels(Object.fromEntries(result.voices.map(voice => [voice.voice_id, voice.label])))
      })
      .catch(() => {
        if (!cancelled) {
          setElevenLabsVoiceOptions(null)
          setElevenLabsVoiceLabels({})
        }
      })

    return () => void (cancelled = true)
  }, [activeSectionId])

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

  const sectionFields = useMemo(() => {
    if (!schema || !config) {
      return new Map<string, [string, ConfigFieldSchema][]>()
    }

    return sectionFieldEntries(schema, config)
  }, [schema, config])

  const fields = sectionFields.get(activeSectionId) ?? []

  // Deep-link target from the command palette (?field=<key>): scroll the row
  // into view and flash it, then drop the param so it doesn't re-fire.
  const [searchParams, setSearchParams] = useSearchParams()
  const targetField = searchParams.get('field')

  useEffect(() => {
    if (!targetField || !config || !schema) {
      return
    }

    const element = document.getElementById(`setting-field-${targetField}`)

    if (!element) {
      return
    }

    element.scrollIntoView({ behavior: 'smooth', block: 'center' })
    element.classList.add('setting-field-highlight')

    const timeout = window.setTimeout(() => element.classList.remove('setting-field-highlight'), 1600)

    setSearchParams(
      previous => {
        const next = new URLSearchParams(previous)
        next.delete('field')

        return next
      },
      { replace: true }
    )

    return () => window.clearTimeout(timeout)
  }, [config, schema, setSearchParams, targetField])

  const needsSchema = activeSectionId !== 'model'

  if (!config || (needsSchema && !schema)) {
    // A failed config/schema fetch must surface a retry, not spin forever.
    if (!profilePending && ((configLoadFailed && !config) || (needsSchema && schemaFailed && !schema))) {
      return (
        <div className="flex h-full min-h-0 flex-1">
          <PanelEmpty
            action={
              <Button
                onClick={() => {
                  void refetchConfig()
                  void refetchSchema()
                }}
                size="sm"
              >
                {t.skills.refresh}
              </Button>
            }
            icon="error"
            title={c.failedLoad}
          />
        </div>
      )
    }

    // Every section keeps its shape via a skeleton; model gets its bespoke one
    // (its catalog fetch is the slow part), the rest the shared field rhythm.
    if (activeSectionId === 'model') {
      return (
        <SettingsContent>
          <div className="mb-6">
            <ModelSettingsSkeleton />
          </div>
        </SettingsContent>
      )
    }

    return <SettingsSkeleton sections={[{ heading: true, rows: 6 }]} />
  }

  const activeSection = SECTIONS.find(s => s.id === activeSectionId)
  const visibleFields = activeSectionId === 'voice' ? fields.filter(([key]) => voiceFieldVisible(key, config)) : fields

  return (
    <SettingsContent revealKey={activeSectionId}>
      {activeSection && activeSectionId !== 'model' && (
        <SectionHeading
          icon={activeSection.icon}
          title={t.settings.sections[activeSection.id] ?? activeSection.label}
        />
      )}
      {activeSectionId === 'model' && (
        <div className="mb-6">
          <ModelSettings onMainModelChanged={onMainModelChanged} />
        </div>
      )}
      {/* Device-local desktop prefs (not config.yaml) — they live here since
          keeping the machine awake and the global Quick Entry chord are both
          power-user, this-computer-only knobs. */}
      {activeSectionId === 'advanced' && (
        <>
          <ToggleRow
            checked={keepAwake}
            description={c.keepAwakeDesc}
            label={c.keepAwakeTitle}
            onChange={setKeepAwake}
          />
          <QuickEntrySettings />
        </>
      )}
      {/* Device-local attach/preview byte cap (main-process IPC guard). Chat is
          where image-attachment behavior already lives, so this sits above the
          schema fields for that section. */}
      {activeSectionId === 'chat' ? <AttachmentSizeSetting /> : null}
      {activeSectionId === 'voice' ? <VoiceWakeSettings config={config} onUpdateConfig={updateConfig} /> : null}
      {visibleFields.length === 0 && activeSectionId !== 'chat' ? (
        <EmptyState description={c.emptyDesc} title={c.emptyTitle} />
      ) : visibleFields.length === 0 ? null : (
        <div className="grid gap-1">
          {visibleFields.map(([key, field]) => (
            <div className="scroll-mt-6 rounded-lg" id={`setting-field-${key}`} key={key}>
              <ConfigField
                descriptionExtra={
                  key === 'memory.provider' && isExternalMemoryProvider(getNested(config, key)) ? (
                    <MemoryConnect provider={String(getNested(config, key))} />
                  ) : undefined
                }
                enumOptions={
                  key === 'tts.elevenlabs.voice_id'
                    ? enumOptionsFor(key, getNested(config, key), config, elevenLabsVoiceOptions ?? undefined)
                    : enumOptionsFor(key, getNested(config, key), config)
                }
                onChange={value => updateConfig(setNested(config, key, value))}
                optionLabels={key === 'tts.elevenlabs.voice_id' ? elevenLabsVoiceLabels : undefined}
                schema={field}
                schemaKey={key}
                value={getNested(config, key)}
              />
              {key === 'memory.provider' && isExternalMemoryProvider(getNested(config, key)) ? (
                <ProviderConfigPanel key={String(getNested(config, key))} provider={String(getNested(config, key))} />
              ) : null}
            </div>
          ))}
        </div>
      )}
    </SettingsContent>
  )
}

/** Free-form MB cap for Desktop's data-URL attach/preview path (main-process). */
function AttachmentSizeSetting() {
  const { t } = useI18n()
  const c = t.settings.config
  const stored = useStore($dataUrlReadMaxMb)
  const [draft, setDraft] = useState(String(stored))

  useEffect(() => {
    void refreshDataUrlReadMaxMb()
  }, [])

  useEffect(() => {
    setDraft(String(stored))
  }, [stored])

  const commit = () => {
    // An empty draft means "reset to the default", not the 1 MB floor
    // (Number('') === 0 would otherwise clamp down to the floor).
    const applied = draft.trim() === '' ? DATA_URL_READ_DEFAULT_MAX_MB : clampDataUrlReadMaxMb(draft)

    // Unchanged: snap the draft back to the stored value and skip the
    // pointless IPC write + haptic.
    if (applied === stored) {
      setDraft(String(stored))

      return
    }

    void setDataUrlReadMaxMb(applied).then(next => {
      setDraft(String(next))

      // On a bridge write failure the store keeps the old value; only
      // celebrate when the new cap actually landed.
      if (next === applied) {
        triggerHaptic('selection')
      }
    })
  }

  return (
    <ListRow
      action={
        <div className="flex items-center gap-2">
          <Input
            aria-label={c.attachmentSizeLabel}
            className="w-20"
            inputMode="numeric"
            max={DATA_URL_READ_MAX_MAX_MB}
            min={DATA_URL_READ_MIN_MAX_MB}
            onBlur={commit}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.currentTarget.blur()
              }
            }}
            type="number"
            value={draft}
          />
          <span className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
            {c.attachmentSizeUnit}
          </span>
        </div>
      }
      description={c.attachmentSizeDesc}
      title={c.attachmentSizeTitle}
    />
  )
}
