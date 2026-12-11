import type { ModelOptionProvider } from '@hermes/shared'
import type { QueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { AuxiliaryModelsResponse, MoaConfigResponse } from '@/hermes'
import { useI18n } from '@/i18n'
import { ChevronDown, Loader2 } from '@/lib/icons'
import { isSubmitEnter } from '@/lib/ime'
import { asText } from '@/lib/text'
import { cn } from '@/lib/utils'
import { normalizeProfileKey } from '@/store/profile'
import type { HermesConfigRecord } from '@/types/hermes'

import { hermesConfigKey } from '../hooks/use-config-record'
import { PageSectionHeader } from '../redesign/page-section'
import { SETTINGS_ROUTE } from '../routes'

import { CONTROL_TEXT } from './constants'
import { FallbackModelsField } from './fallback-models-field'
import { getNested } from './helpers'
import { ModelSelect } from './model-select'
import { ListRow } from './primitives'
import { SettingsCard, SettingsGroup, SettingsLinkRow } from './settings-card'
export type ModelSettingsSubpage = 'auxiliary' | 'delegation' | 'moa'

/** Count complete `{ provider, model }` fallback pairs in `fallback_providers`. */
export function countConfiguredFallbacks(value: unknown): number {
  if (!Array.isArray(value)) {
    return 0
  }

  let count = 0

  for (const item of value) {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>

      if (String(record.provider ?? '').trim() && String(record.model ?? '').trim()) {
        count += 1
      }
    } else if (typeof item === 'string' && item.includes('/')) {
      count += 1
    }
  }

  return count
}

/** Read a profile's fallback count from the active record or React Query config cache without triggering fetches. */
export function fallbackBadgeForProfile(
  queryClient: QueryClient,
  profileName: string,
  currentScope: string | undefined,
  currentConfig: HermesConfigRecord | undefined
): string | undefined {
  const normalized = normalizeProfileKey(profileName)
  const activeKey = currentScope ? normalizeProfileKey(currentScope) : undefined

  const record =
    activeKey && normalized === activeKey && currentConfig
      ? currentConfig
      : queryClient.getQueryData<HermesConfigRecord>(hermesConfigKey(profileName))

  if (!record) {
    return undefined
  }

  const count = countConfiguredFallbacks(getNested(record, 'fallback_providers'))

  return count > 0 ? `${count} fb` : 'no fb'
}

export function FallbackModelsSection({
  description,
  onChange,
  title,
  value
}: {
  description: string
  onChange: (next: Record<string, unknown>[]) => void
  title: string
  value: unknown
}) {
  const { locale } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'
  const configured = countConfiguredFallbacks(value)
  const meta =
    configured > 0
      ? isZh
        ? `已配置 ${configured} 项`
        : isZhHant
          ? `已設定 ${configured} 項`
          : `${configured} configured`
      : isZh || isZhHant
        ? '无'
        : 'None'

  return (
    <SettingsGroup
      description={description}
      id="setting-field-fallback_providers"
      meta={meta}
      title={title}
    >
      <FallbackModelsField onChange={onChange} value={value} variant="card" />
    </SettingsGroup>
  )
}

function auxiliarySummary(auxiliary: AuxiliaryModelsResponse | null, locale: string): string {
  const autoLabel = locale === 'zh' ? '自动' : locale === 'zh-hant' ? '自動' : 'Auto'

  if (!auxiliary) {
    return autoLabel
  }

  const custom = auxiliary.tasks.filter(task => {
    const provider = (task.provider ?? '').trim().toLowerCase()

    return Boolean(provider && provider !== 'auto' && provider !== 'main')
  }).length

  if (custom > 0) {
    return locale === 'zh' ? `${custom} 项自定义` : locale === 'zh-hant' ? `${custom} 項自訂` : `${custom} custom`
  }

  return autoLabel
}

function delegationSummary(config: HermesConfigRecord | undefined, locale: string): string {
  const inheritLabel = locale === 'zh' ? '继承主模型' : locale === 'zh-hant' ? '繼承主模型' : 'Inherits main'

  if (!config) {
    return inheritLabel
  }

  const backend = asText(getNested(config, 'delegation.backend'))

  if (backend && backend !== 'default') {
    return backend
  }

  const model = asText(getNested(config, 'delegation.model'))

  return model || inheritLabel
}

function moaSummary(moa: MoaConfigResponse | null, locale: string): string {
  const offLabel = locale === 'zh' ? '关闭' : locale === 'zh-hant' ? '關閉' : 'Off'

  if (!moa) {
    return offLabel
  }

  const activeName = moa.active_preset || moa.default_preset
  const preset = activeName ? moa.presets[activeName] : undefined

  if (!preset || preset.enabled === false) {
    return offLabel
  }

  return activeName
}

export function MoreModelSettingsSection({
  auxiliary,
  config,
  moa,
  onOpenSubpage
}: {
  auxiliary: AuxiliaryModelsResponse | null
  config: HermesConfigRecord | undefined
  moa: MoaConfigResponse | null
  onOpenSubpage: (page: ModelSettingsSubpage) => void
}) {
  const { locale, t } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'

  return (
    <SettingsGroup
      description={
        isZh
          ? '用于后台任务、子智能体委派与多模型合成的专用模型。'
          : isZhHant
            ? '用於背景任務、子智慧體委派與多模型合成的專用模型。'
            : 'Specialized models for background tasks, delegation, and synthesis.'
      }
      title={isZh ? '更多模型设置' : isZhHant ? '更多模型設定' : 'More model settings'}
    >
      <SettingsCard data-slot="more-model-settings-card">
        <SettingsLinkRow
          description={
            isZh
              ? '视觉理解、上下文压缩、网页提取与后台任务'
              : isZhHant
                ? '視覺理解、上下文壓縮、網頁擷取與背景任務'
                : 'Vision, compression, web extraction, and background tasks'
          }
          meta={auxiliarySummary(auxiliary, locale)}
          onClick={() => onOpenSubpage('auxiliary')}
          title={t.settings.subpages.modelAuxiliary}
        />
        <SettingsLinkRow
          description={
            isZh
              ? '委派子智能体的模型、提供商与路由规则'
              : isZhHant
                ? '委派子智慧體的模型、供應商與路由規則'
                : 'Model, provider, and routing rules for delegated subagents'
          }
          meta={delegationSummary(config, locale)}
          onClick={() => onOpenSubpage('delegation')}
          title={t.settings.subpages.advancedDelegation}
        />
        <SettingsLinkRow
          description={
            isZh
              ? '组合多个参考模型与聚合预设'
              : isZhHant
                ? '組合多個參考模型與聚合預設'
                : 'Combine multiple reference models and an aggregator preset'
          }
          meta={moaSummary(moa, locale)}
          onClick={() => onOpenSubpage('moa')}
          title={t.settings.subpages.modelMoa}
        />
      </SettingsCard>
    </SettingsGroup>
  )
}

/** Surface global settings that have no top-level Settings Home row from Advanced › Desktop & startup. */
export function AdvancedGlobalLinks() {
  const { locale, t } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'
  const navigate = useNavigate()

  return (
    <SettingsGroup
      description={
        isZh
          ? '更多工作区级工具与插件配置。'
          : isZhHant
            ? '更多工作區級工具與外掛設定。'
            : 'Additional workspace-wide tools and plugin configuration.'
      }
      title={isZh ? '更多设置' : isZhHant ? '更多設定' : 'More settings'}
    >
      <SettingsCard data-slot="advanced-global-links">
        <SettingsLinkRow
          description={
            isZh
              ? '备份或迁移你的 Hermes 配置与智能体'
              : isZhHant
                ? '備份或遷移你的 Hermes 設定與智慧體'
                : 'Back up or transfer your Hermes setup and agents'
          }
          onClick={() => void navigate(`${SETTINGS_ROUTE}?tab=backup`)}
          title={t.settings.nav.backup}
        />
        <SettingsLinkRow
          description={
            isZh
              ? '工具凭据、提供商密钥与自定义环境变量'
              : isZhHant
                ? '工具憑證、供應商金鑰與自訂環境變數'
                : 'Tool credentials, provider keys, and custom environment variables'
          }
          onClick={() => void navigate(`${SETTINGS_ROUTE}?tab=keys`)}
          title={t.settings.nav.apiKeys}
        />
        <SettingsLinkRow
          description={
            isZh
              ? '配置已安装的桌面端与智能体插件'
              : isZhHant
                ? '設定已安裝的桌面端與智慧體外掛'
                : 'Configure installed desktop and agent plugins'
          }
          onClick={() => void navigate(`${SETTINGS_ROUTE}?tab=plugins`)}
          title={t.settings.nav.plugins}
        />
      </SettingsCard>
    </SettingsGroup>
  )
}

function MainModelControls({
  children,
  enabled,
  label,
  title,
  description
}: {
  children: ReactNode
  enabled?: boolean
  label: string
  title: string
  description: string
}) {
  if (!enabled) {
    return <>{children}</>
  }

  return (
    <SettingsCard>
      <ListRow
        action={
          <Popover>
            <PopoverTrigger asChild>
              <Button aria-label={title} className="max-w-full" size="lg" variant="outline">
                <span className="truncate">{label}</span>
                <ChevronDown />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[min(28rem,calc(100vw-2rem))] max-h-[80vh] overflow-y-auto">
              {children}
            </PopoverContent>
          </Popover>
        }
        description={description}
        title={title}
      />
    </SettingsCard>
  )
}

function MainModelActionControl({
  activating,
  apiKeyDraft,
  needsSetup,
  onActivateApiKey,
  onApiKeyDraftChange,
  onSelectModel,
  onStartProviderSetup,
  selectedModel,
  selectedProvider,
  selectedProviderModels,
  selectedProviderRow,
  setupIsApiKey
}: {
  activating: boolean
  apiKeyDraft: string
  needsSetup: boolean
  onActivateApiKey: () => void
  onApiKeyDraftChange: (value: string) => void
  onSelectModel: (model: string) => void
  onStartProviderSetup: () => void
  selectedModel: string
  selectedProvider: string
  selectedProviderModels: readonly string[]
  selectedProviderRow?: ModelOptionProvider
  setupIsApiKey: boolean
}) {
  const { locale, t } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'
  const m = t.settings.model

  if (!needsSetup) {
    return (
      <ModelSelect
        aria-label={m.model}
        className="w-full min-w-0 max-w-full @2xl:w-72 [&_[data-slot=select-value]]:truncate"
        models={selectedProviderModels}
        onValueChange={onSelectModel}
        provider={selectedProviderRow}
        providerSlug={selectedProvider}
        value={selectedModel}
      />
    )
  }

  if (!setupIsApiKey) {
    return (
      <Button onClick={onStartProviderSetup} size="sm" variant="textStrong">
        {m.setUpProvider(selectedProviderRow?.name ?? m.setupProviderFallback)}
      </Button>
    )
  }

  const keyName = selectedProviderRow?.key_env ?? (isZh ? 'API 密钥' : isZhHant ? 'API 金鑰' : 'API key')

  return (
    <div className="grid w-full min-w-0 max-w-full @2xl:w-72 justify-items-end gap-2">
      <Input
        autoComplete="off"
        className={cn('min-w-0', CONTROL_TEXT)}
        onChange={event => onApiKeyDraftChange(event.target.value)}
        onKeyDown={event => {
          if (isSubmitEnter(event)) {
            onActivateApiKey()
          }
        }}
        placeholder={isZh ? `粘贴 ${keyName}` : isZhHant ? `貼上 ${keyName}` : `Paste ${keyName}`}
        type="password"
        value={apiKeyDraft}
      />
      <Button disabled={!apiKeyDraft.trim() || activating} onClick={onActivateApiKey} size="sm">
        {activating && <Loader2 className="size-3.5 animate-spin" />}
        {activating
          ? isZh
            ? '正在激活...'
            : isZhHant
              ? '正在啟用...'
              : 'Activating...'
          : isZh
            ? '激活'
            : isZhHant
              ? '啟用'
              : 'Activate'}
      </Button>
    </div>
  )
}

function MainModelSetupNote({
  needsSetup,
  selectedProviderRow,
  setupIsApiKey
}: {
  needsSetup: boolean
  selectedProviderRow?: ModelOptionProvider
  setupIsApiKey: boolean
}) {
  const { locale } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'

  if (!needsSetup || setupIsApiKey || !selectedProviderRow) {
    return null
  }

  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {selectedProviderRow.auth_type === 'api_key'
        ? isZh
          ? `${selectedProviderRow.name} 需要 API 密钥 — 请先完成设置以选择模型。`
          : isZhHant
            ? `${selectedProviderRow.name} 需要 API 金鑰 — 請先完成設定以選擇模型。`
            : `${selectedProviderRow.name} needs an API key — set it up to choose a model.`
        : isZh
          ? `${selectedProviderRow.name} 通过浏览器登录 — Hermes 会为你自动完成流程。`
          : isZhHant
            ? `${selectedProviderRow.name} 透過瀏覽器登入 — Hermes 會為你自動完成流程。`
            : `${selectedProviderRow.name} signs in through your browser — Hermes runs the flow for you.`}
    </p>
  )
}

export interface MainModelSectionProps {
  activating: boolean
  agentLayout?: boolean
  apiKeyDraft: string
  applying: boolean
  mainDefaults: ReactNode
  mainModel: { model: string; provider: string } | null
  mainNotices: ReactNode
  mainProviderOptions: readonly ModelOptionProvider[]
  needsSetup: boolean
  onActivateApiKey: () => void
  onApiKeyDraftChange: (value: string) => void
  onApply: () => void
  onSelectModel: (model: string) => void
  onStartProviderSetup: () => void
  onSwitchProvider: (slug: string) => void
  selectedModel: string
  selectedProvider: string
  selectedProviderModels: readonly string[]
  selectedProviderRow?: ModelOptionProvider
  setupIsApiKey: boolean
  unifiedLayout?: boolean
}

export function MainModelSection(props: MainModelSectionProps) {
  const { t } = useI18n()
  const m = t.settings.model
  const {
    agentLayout,
    applying,
    mainDefaults,
    mainModel,
    mainNotices,
    mainProviderOptions,
    needsSetup,
    onApply,
    onSwitchProvider,
    selectedModel,
    selectedProvider,
    selectedProviderRow,
    setupIsApiKey,
    unifiedLayout
  } = props

  const rows = (
    <>
      <ListRow
        action={
          <Select onValueChange={onSwitchProvider} value={selectedProviderRow?.slug ?? selectedProvider}>
            <SelectTrigger
              aria-label={m.provider}
              className={cn(
                'w-full min-w-0 max-w-full @2xl:w-72 [&_[data-slot=select-value]]:truncate',
                CONTROL_TEXT
              )}
            >
              <SelectValue placeholder={m.provider} />
            </SelectTrigger>
            <SelectContent>
              {mainProviderOptions.map(provider => (
                <SelectItem key={provider.slug || 'none'} value={provider.slug || 'none'}>
                  {provider.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
        title={m.provider}
      />
      <ListRow action={<MainModelActionControl {...props} />} title={m.model} />
    </>
  )

  const fields = (
    <>
      {!unifiedLayout && <p className="mb-3 text-xs text-muted-foreground">{m.appliesDesc}</p>}
      {unifiedLayout ? rows : <div className="grid gap-1">{rows}</div>}
      {!needsSetup && (
        <div className={unifiedLayout ? 'unified-model-apply-row' : 'flex justify-end pt-1'}>
          <Button disabled={!selectedProvider || !selectedModel || applying} onClick={onApply} size="sm">
            {applying && <Loader2 className="size-3.5 animate-spin" />}
            {applying ? m.applying : t.common.apply}
          </Button>
        </div>
      )}
      <MainModelSetupNote
        needsSetup={needsSetup}
        selectedProviderRow={selectedProviderRow}
        setupIsApiKey={setupIsApiKey}
      />
    </>
  )

  if (unifiedLayout) {
    return (
      <SettingsGroup description={m.appliesDesc} title={t.settings.subpages.modelMain}>
        <SettingsCard data-slot="unified-main-model-card">{fields}</SettingsCard>
        {mainNotices}
      </SettingsGroup>
    )
  }

  return (
    <section className={agentLayout ? 'agent-settings-main-model' : undefined}>
      {agentLayout && <PageSectionHeader heading="h3" title={t.settings.subpages.modelMain} />}
      <MainModelControls
        description={m.appliesDesc}
        enabled={agentLayout}
        label={mainModel?.model || m.model}
        title={m.model}
      >
        {fields}
        {!agentLayout && mainDefaults}
        {!agentLayout && mainNotices}
      </MainModelControls>
      {/* A closed picker popover must not hide a load or apply failure. */}
      {agentLayout && mainNotices}
    </section>
  )
}
