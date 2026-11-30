import { useCallback, useEffect, useRef, useState } from 'react'

import { PageLoader } from '@/components/page-loader'
import { Button } from '@/components/ui/button'
import { DisclosureCaret } from '@/components/ui/disclosure-caret'
import { getMemoryProviderConfig, saveMemoryProviderConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { localizeMemoryProvider } from '@/i18n/catalogs'
import { SlidersHorizontal } from '@/lib/icons'
import { notifyError } from '@/store/notifications'
import type { MemoryProviderConfig, MemoryProviderField } from '@/types/hermes'

import { useOnProfileSwitch } from '../../hooks/use-on-profile-switch'
import { ListRow, Pill } from '../primitives'

import { FieldControl, FieldTitle, localizeMemoryField } from './field-control'
import { ProviderConfigModal } from './provider-config-modal'

// Inline fields only: the compact panel must never re-write modal-owned keys.
function seedValues(config: MemoryProviderConfig): Record<string, string> {
  return Object.fromEntries(
    config.fields.filter(field => field.inline).map(field => [field.key, field.kind === 'secret' ? '' : field.value])
  )
}

export function ProviderConfigPanel({ provider }: { provider: string }) {
  const { locale, t } = useI18n()
  const mc = t.settings.memoryConfig
  const [config, setConfig] = useState<MemoryProviderConfig | null>(null)
  const [loadError, setLoadError] = useState<null | string>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState<Record<string, string>>({})
  const [expanded, setExpanded] = useState(true)
  const [showModal, setShowModal] = useState(false)
  const requestSeqRef = useRef(0)
  const loadFailedRef = useRef(mc.loadFailed)
  loadFailedRef.current = mc.loadFailed

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current

    try {
      const next = await getMemoryProviderConfig(provider)

      if (requestSeqRef.current !== seq) {
        return
      }

      const seed = seedValues(next)
      setConfig(next)
      setValues(seed)
      setSaved(seed)
      setLoadError(null)
    } catch (err) {
      if (requestSeqRef.current !== seq) {
        return
      }

      setConfig(null)
      setLoadError(err instanceof Error ? err.message : loadFailedRef.current)
    }
  }, [provider])

  // eslint-disable-next-line no-restricted-syntax -- stale-request guard ref, not an atom mirror
  useEffect(() => {
    setConfig(null)
    setLoadError(null)
    setValues({})
    setSaved({})
    setShowModal(false)
    void refresh()

    return () => {
      requestSeqRef.current += 1
    }
  }, [refresh])

  useOnProfileSwitch(() => {
    requestSeqRef.current += 1
    setConfig(null)
    setLoadError(null)
    setValues({})
    setSaved({})
    setShowModal(false)
    void refresh()
  })

  // Autosave, matching the settings page around the panel: one-key partial PUT
  // on commit, silent on success, no full refresh (it would reset sibling drafts).
  const commitField = useCallback(
    async (field: MemoryProviderField, value: string) => {
      if (value === (saved[field.key] ?? '') || (field.kind === 'secret' && !value.trim())) {
        return
      }

      const seq = requestSeqRef.current

      try {
        await saveMemoryProviderConfig(provider, { [field.key]: value })

        if (requestSeqRef.current !== seq) {
          return
        }

        if (field.kind === 'secret') {
          setValues(current => ({ ...current, [field.key]: '' }))
          setConfig(
            current =>
              current && {
                ...current,
                fields: current.fields.map(f => (f.key === field.key ? { ...f, is_set: true } : f))
              }
          )
        } else {
          setSaved(current => ({ ...current, [field.key]: value }))
        }
      } catch (err) {
        if (requestSeqRef.current === seq) {
          notifyError(err, mc.saveFieldFailed(field.label))
        }
      }
    },
    [mc, provider, saved]
  )

  // Providers without a declared config surface (e.g. builtin) render nothing.
  if (config && config.fields.length === 0) {
    return null
  }

  if (!config) {
    if (loadError) {
      return (
        <div className="flex items-center justify-between gap-3 py-2">
          <span className="text-[length:var(--conversation-caption-font-size)] text-muted-foreground">
            {mc.loadFailedWithError(loadError)}
          </span>
          <Button onClick={() => void refresh()} size="sm" type="button" variant="secondary">
            {mc.retry}
          </Button>
        </div>
      )
    }

    return <PageLoader className="min-h-24" label={mc.loading} />
  }

  const providerLabel =
    localizeMemoryProvider(provider, { label: config.label, description: '' }, locale).label ?? config.label

  const inlineFields = config.fields
    .filter(field => field.inline)
    .map(field => localizeMemoryField(provider, field, mc.fields, locale))

  const secretFields = config.fields
    .filter(field => field.kind === 'secret')
    .map(field => localizeMemoryField(provider, field, mc.fields, locale))

  const hasFullConfig = config.fields.some(field => !field.inline)

  return (
    <section className="py-1">
      <div className="flex items-center gap-2 py-2">
        <button
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          onClick={() => setExpanded(open => !open)}
          type="button"
        >
          <DisclosureCaret open={expanded} />
          <span className="text-[length:var(--conversation-text-font-size)] font-medium text-foreground">
            {mc.providerSettingsTitle(providerLabel)}
          </span>
          {secretFields.map(field => (
            <Pill key={field.key}>{field.is_set ? mc.fieldSet(field.label) : mc.fieldNotSet(field.label)}</Pill>
          ))}
        </button>
        {hasFullConfig && (
          <Button onClick={() => setShowModal(true)} size="sm" type="button" variant="secondary">
            <SlidersHorizontal className="size-3.5" />
            {mc.fullConfig}
          </Button>
        )}
      </div>

      {expanded && (
        <div className="ml-1.5 border-l-2 border-(--ui-accent-secondary)/25 pb-4 pl-4 pr-4">
          {inlineFields.map(field => (
            <div className="border-b border-border/40 last:border-b-0" key={field.key}>
              <ListRow
                action={
                  <FieldControl
                    field={field}
                    onChange={value => setValues(current => ({ ...current, [field.key]: value }))}
                    onCommit={value => void commitField(field, value)}
                    value={values[field.key] ?? ''}
                  />
                }
                description={field.description}
                title={<FieldTitle field={field} />}
              />
            </div>
          ))}
        </div>
      )}

      {hasFullConfig && (
        <ProviderConfigModal
          config={config}
          onOpenChange={setShowModal}
          onSaved={refresh}
          open={showModal}
          provider={provider}
        />
      )}
    </section>
  )
}
