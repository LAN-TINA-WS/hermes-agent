import { useStore } from '@nanostores/react'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { saveMemoryProviderConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { localizeMemoryProvider } from '@/i18n/catalogs'
import { ExternalLink, Loader2, Save, SlidersHorizontal } from '@/lib/icons'
import { notify, notifyError } from '@/store/notifications'
import { $activeGatewayProfile } from '@/store/profile'
import type { MemoryProviderConfig, MemoryProviderField } from '@/types/hermes'

import { useOnProfileSwitch } from '../../hooks/use-on-profile-switch'
import { ListRow } from '../primitives'

import { FieldControl, FieldTitle, localizeMemoryField } from './field-control'

// Secrets seed blank: values are write-only and blank keeps the stored one.
function seedAll(config: MemoryProviderConfig): Record<string, string> {
  return Object.fromEntries(config.fields.map(field => [field.key, field.kind === 'secret' ? '' : field.value]))
}

// Group fields in declared order, preserving first-seen group sequence.
function groupFields(fields: MemoryProviderField[]): [string, MemoryProviderField[]][] {
  const groups: [string, MemoryProviderField[]][] = []

  for (const field of fields) {
    const name = field.group || ''
    const bucket = groups.find(([key]) => key === name)

    if (bucket) {
      bucket[1].push(field)
    } else {
      groups.push([name, [field]])
    }
  }

  return groups
}

export function ProviderConfigModal({
  config,
  provider,
  open,
  onOpenChange,
  onSaved
}: {
  config: MemoryProviderConfig
  provider: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: () => Promise<void> | void
}) {
  const { locale, t } = useI18n()
  const mc = t.settings.memoryConfig
  const activeProfile = useStore($activeGatewayProfile)
  const [values, setValues] = useState<Record<string, string>>({})
  const [seeded, setSeeded] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const profileEpochRef = useRef(0)

  useOnProfileSwitch(() => {
    profileEpochRef.current += 1
    setSaving(false)
    onOpenChange(false)
  })

  // Reseed on open so edits never start from a stale prior-session snapshot.
  useEffect(() => {
    if (open) {
      const seed = seedAll(config)
      setSeeded(seed)
      setValues(seed)
    }
  }, [open, config])

  const providerLabel =
    localizeMemoryProvider(provider, { label: config.label, description: '' }, locale).label ?? config.label

  const save = async () => {
    // Untouched keys stay unsubmitted; runtime defaults still own their values.
    const edited = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== seeded[key]))
    const epoch = profileEpochRef.current

    setSaving(true)

    try {
      await saveMemoryProviderConfig(provider, edited)

      if (profileEpochRef.current !== epoch) {
        return
      }

      notify({ kind: 'success', title: mc.savedTitle(providerLabel), message: mc.savedMessage })
      await onSaved()

      if (profileEpochRef.current === epoch) {
        onOpenChange(false)
      }
    } catch (err) {
      if (profileEpochRef.current === epoch) {
        notifyError(err, mc.saveFailed(providerLabel))
      }
    } finally {
      if (profileEpochRef.current === epoch) {
        setSaving(false)
      }
    }
  }

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent bodyClassName="dt-portal-scrollbar" className="max-w-2xl">
        <DialogHeader>
          <DialogTitle icon={SlidersHorizontal}>{mc.fullConfigTitle(providerLabel)}</DialogTitle>
          <DialogDescription>{mc.fullConfigDesc(providerLabel, activeProfile)}</DialogDescription>
          {config.docs_url && (
            <a
              className="inline-flex w-fit items-center gap-1 text-[length:var(--conversation-caption-font-size)] text-(--ui-accent-secondary) underline-offset-4 transition-colors hover:underline"
              href={config.docs_url}
              onClick={event => {
                if (window.hermesDesktop?.openExternal) {
                  event.preventDefault()
                  void window.hermesDesktop.openExternal(config.docs_url)
                }
              }}
              rel="noreferrer"
              target="_blank"
            >
              {mc.configReference(providerLabel)}
              <ExternalLink className="size-3" />
            </a>
          )}
        </DialogHeader>

        <div className="min-w-0">
          {groupFields(config.fields).map(([group, fields]) => {
            const groupLabel = group ? (mc.groups[group] ?? group) : mc.otherGroup

            return (
              <section className="mt-6 first:mt-2" key={group || '__other__'}>
                <h3 className="border-b border-(--ui-accent-secondary)/30 pb-1.5 font-mono text-[0.68rem] uppercase tracking-wide text-(--ui-accent-secondary)">
                  {groupLabel}
                </h3>
                <div className="pl-1">
                  {fields.map(rawField => {
                    const field = localizeMemoryField(provider, rawField, mc.fields, locale)

                    return (
                      <div className="border-b border-border/40 last:border-b-0" key={field.key}>
                        <ListRow
                          action={
                            <FieldControl
                              field={field}
                              onChange={value => setValues(current => ({ ...current, [field.key]: value }))}
                              value={values[field.key] ?? ''}
                            />
                          }
                          description={field.description}
                          title={<FieldTitle field={field} />}
                        />
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button size="sm" type="button" variant="ghost">
              {mc.cancel}
            </Button>
          </DialogClose>
          <Button disabled={saving} onClick={() => void save()} size="sm">
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save />}
            {mc.saveChanges}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
