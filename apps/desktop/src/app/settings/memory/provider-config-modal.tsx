import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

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
import type { ProfileScope } from '@/hermes'
import { saveMemoryProviderConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { ExternalLink, Loader2, Save, SlidersHorizontal } from '@/lib/icons'
import { shellCopy } from '@/lib/shell-copy'
import { notify, notifyError } from '@/store/notifications'
import { $activeGatewayProfile } from '@/store/profile'
import type { MemoryProviderConfig, MemoryProviderField } from '@/types/hermes'

import { ListRow } from '../primitives'

import { FieldControl, FieldTitle } from './field-control'

// Secrets seed blank: values are write-only and blank keeps the stored one.
function seedAll(config: MemoryProviderConfig): Record<string, string> {
  return Object.fromEntries(config.fields.map(field => [field.key, field.kind === 'secret' ? '' : field.value]))
}

// Group fields in declared order, preserving first-seen group sequence.
function groupFields(fields: MemoryProviderField[], otherLabel: string): [string, MemoryProviderField[]][] {
  const groups: [string, MemoryProviderField[]][] = []

  for (const field of fields) {
    const name = field.group || otherLabel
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
  profile = null,
  provider,
  open,
  onOpenChange,
  onSaved
}: {
  config: MemoryProviderConfig
  profile?: ProfileScope
  provider: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: () => Promise<void> | void
}) {
  const { locale } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'
  const activeProfile = useStore($activeGatewayProfile)
  const [values, setValues] = useState<Record<string, string>>({})
  const [seeded, setSeeded] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)

  // Reseed on open so edits never start from a stale prior-session snapshot.
  useEffect(() => {
    if (open) {
      const seed = seedAll(config)
      setSeeded(seed)
      setValues(seed)
    }
  }, [open, config])

  const save = async () => {
    // Untouched keys stay unsubmitted; runtime defaults still own their values.
    const edited = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== seeded[key]))

    setSaving(true)

    try {
      await saveMemoryProviderConfig(provider, edited, profile)
      notify({
        kind: 'success',
        title: isZh ? `${config.label} 已保存` : isZhHant ? `${config.label} 已儲存` : `${config.label} saved`,
        message: isZh
          ? '记忆提供商配置已更新。'
          : isZhHant
            ? '記憶供應商設定已更新。'
            : 'Memory provider configuration updated.'
      })
      await onSaved()
      onOpenChange(false)
    } catch (err) {
      notifyError(
        err,
        isZh
          ? `保存 ${config.label} 设置失败`
          : isZhHant
            ? `儲存 ${config.label} 設定失敗`
            : `Failed to save ${config.label} settings`
      )
    } finally {
      setSaving(false)
    }
  }

  const profileTarget = (typeof profile === 'string' ? profile : profile?.profile) ?? activeProfile
  const targetNoun = shellCopy({
    classic: isZh ? '配置文件' : isZhHant ? '設定檔' : 'profile',
    redesign: isZh ? '智能体' : isZhHant ? '智慧體' : 'agent'
  })
  const otherGroupLabel = isZh || isZhHant ? '其他' : 'Other'

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent bodyClassName="dt-portal-scrollbar" className="max-w-2xl">
        <DialogHeader>
          <DialogTitle icon={SlidersHorizontal}>
            {isZh
              ? `${config.label} — 完整配置`
              : isZhHant
                ? `${config.label} — 完整設定`
                : `${config.label} — full configuration`}
          </DialogTitle>
          <DialogDescription>
            {isZh ? (
              <>
                <span className="font-medium">{profileTarget}</span> {targetNoun} 的全部 {config.label}{' '}
                选项。留空字段将回退到解析出的主机配置或内置默认值。
              </>
            ) : isZhHant ? (
              <>
                <span className="font-medium">{profileTarget}</span> {targetNoun} 的全部 {config.label}{' '}
                選項。留空欄位將回退至解析出的主機設定或內建預設值。
              </>
            ) : (
              <>
                Every {config.label} option for the <span className="font-medium">{profileTarget}</span> {targetNoun}.
                Blank fields fall back to the resolved host or built-in default.
              </>
            )}
          </DialogDescription>
          {config.docs_url && (
            <a
              className="inline-flex w-fit items-center gap-1 text-[length:var(--conversation-caption-font-size)] text-(--ui-accent-secondary) underline-offset-4 transition-colors hover:underline"
              href={config.docs_url}
              onClick={event => {
                event.preventDefault()
                void window.hermesDesktop?.openExternal?.(config.docs_url)
              }}
              rel="noreferrer"
              target="_blank"
            >
              {isZh
                ? `${config.label} 配置参考`
                : isZhHant
                  ? `${config.label} 設定參考`
                  : `${config.label} configuration reference`}
              <ExternalLink className="size-3" />
            </a>
          )}
        </DialogHeader>

        <div className="min-w-0">
          {groupFields(config.fields, otherGroupLabel).map(([group, fields]) => (
            <section className="mt-6 first:mt-2" key={group}>
              <h3 className="border-b border-(--ui-accent-secondary)/30 pb-1.5 font-mono text-[0.68rem] uppercase tracking-wide text-(--ui-accent-secondary)">
                {group}
              </h3>
              <div className="pl-1">
                {fields.map(field => (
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
                ))}
              </div>
            </section>
          ))}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button size="sm" type="button" variant="ghost">
              {isZh || isZhHant ? '取消' : 'Cancel'}
            </Button>
          </DialogClose>
          <Button disabled={saving} onClick={() => void save()} size="sm">
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save />}
            {isZh ? '保存更改' : isZhHant ? '儲存變更' : 'Save changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
