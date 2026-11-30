import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'

import { codiconIcon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { getHermesConfigDefaults, getHermesConfigRecord, saveHermesConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import {
  Archive,
  BarChart3,
  Bell,
  Download,
  Globe,
  Info,
  Keyboard,
  KeyRound,
  Package,
  RefreshCw,
  Settings2,
  Upload,
  Wrench,
  Zap
} from '@/lib/icons'
import { notify, notifyError } from '@/store/notifications'
import type { HermesConfigRecord } from '@/types/hermes'

import { setHermesConfigCache } from '../hooks/use-config-record'
import { useRouteEnumParam } from '../hooks/use-route-enum-param'
import { OverlayIconButton } from '../overlays/overlay-chrome'
import { OverlayMain, OverlayNav, type OverlayNavGroup, OverlaySplitLayout } from '../overlays/overlay-split-layout'
import { OverlayView } from '../overlays/overlay-view'
import { SKILLS_ROUTE } from '../routes'

import { AboutSettings } from './about-settings'
import { AppearanceSettings } from './appearance-settings'
import { BillingSettings } from './billing'
import { ConfigSettings } from './config-settings'
import { SECTIONS } from './constants'
import { GatewaySettings } from './gateway-settings'
import { KeybindSettings } from './keybind-settings'
import { KEYS_VIEWS, KeysSettings, type KeysView } from './keys-settings'
import { NotificationsSettings } from './notifications-settings'
import { PluginsSettings } from './plugins-settings'
import { PROVIDER_VIEWS, ProvidersSettings, type ProviderView } from './providers-settings'
import { SessionsSettings } from './sessions-settings'
import type { SettingsPageProps, SettingsView as SettingsViewId } from './types'

const SETTINGS_VIEWS: readonly SettingsViewId[] = [
  ...SECTIONS.map(s => `config:${s.id}` as SettingsViewId),
  'providers',
  'gateway',
  'keybinds',
  'keys',
  'notifications',
  'billing',
  'plugins',
  'sessions',
  'about'
]

export function SettingsView({ onClose, onConfigSaved, onMainModelChanged }: SettingsPageProps) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { hash, pathname, search } = useLocation()

  // MCP moved out of Settings into Capabilities (/skills?tab=mcp). Keep old
  // `/settings?tab=mcp` deep links working — `useRouteEnumParam` would silently
  // coerce the unknown tab to the default view otherwise. Preserve `server=` so
  // an old bookmark still lands on (and highlights) the selected server.
  useEffect(() => {
    const params = new URLSearchParams(search)

    if (params.get('tab') === 'mcp') {
      const server = params.get('server')
      const suffix = server ? `&server=${encodeURIComponent(server)}` : ''
      navigate(`${SKILLS_ROUTE}?tab=mcp${suffix}`, { replace: true })
    }
  }, [navigate, search])

  const [activeView, setActiveView] = useRouteEnumParam('tab', SETTINGS_VIEWS, 'config:model' as SettingsViewId)
  // Providers subnav (Accounts vs API keys) lives in its own param so each
  // sub-view is deep-linkable and survives a refresh.
  const [providerView, setProviderView] = useRouteEnumParam<ProviderView>('pview', PROVIDER_VIEWS, 'accounts')
  const [keysView] = useRouteEnumParam<KeysView>('kview', KEYS_VIEWS, 'tools')

  // Jump to a section + its sub-view in one navigate. Two sequential setters
  // would each read the same stale `search` and the second would clobber the
  // first's `tab` — so the sub-view never opened on narrow screens.
  const openSubView = useCallback(
    (tab: SettingsViewId, param: string, value: string, fallback: string) => {
      const params = new URLSearchParams(search)
      params.set('tab', tab)

      if (value === fallback) {
        params.delete(param)
      } else {
        params.set(param, value)
      }

      const qs = params.toString()
      navigate({ hash, pathname, search: qs ? `?${qs}` : '' }, { replace: true })
    },
    [hash, navigate, pathname, search]
  )

  const openProviderView = useCallback(
    (view: ProviderView) => openSubView('providers', 'pview', view, 'accounts'),
    [openSubView]
  )

  const openKeysView = useCallback((view: KeysView) => openSubView('keys', 'kview', view, 'tools'), [openSubView])

  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [configRevision, setConfigRevision] = useState(0)

  const handleImport = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''

    if (!file) {
      return
    }

    const reader = new FileReader()

    reader.onerror = () => notifyError(reader.error, t.settings.config.invalidJson)

    reader.onload = () => {
      void (async () => {
        try {
          const parsed: unknown = JSON.parse(String(reader.result))

          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(t.settings.config.invalidJson)
          }

          const record = parsed as HermesConfigRecord
          const result = await saveHermesConfig(record)

          if (!result.ok) {
            throw new Error(t.settings.config.autosaveFailed)
          }

          const fresh = await getHermesConfigRecord().catch(() => record)
          setHermesConfigCache(fresh)
          setConfigRevision(rev => rev + 1)
          triggerHaptic('success')
          notify({ kind: 'success', title: t.settings.config.imported, message: '' })
          onConfigSaved?.()
        } catch (err) {
          notifyError(err, t.settings.config.invalidJson)
        }
      })()
    }

    reader.readAsText(file)
  }

  const exportConfig = async () => {
    try {
      const cfg = await getHermesConfigRecord()
      const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'hermes-config.json'
      a.click()
      URL.revokeObjectURL(url)
      triggerHaptic('success')
    } catch (err) {
      notifyError(err, t.settings.exportFailed)
    }
  }

  const resetConfig = async () => {
    if (!window.confirm(t.settings.resetConfirm)) {
      return
    }

    try {
      const defaults = await getHermesConfigDefaults()
      const result = await saveHermesConfig(defaults)

      if (!result.ok) {
        throw new Error(t.settings.resetFailed)
      }

      const fresh = await getHermesConfigRecord().catch(() => defaults)
      setHermesConfigCache(fresh)
      setConfigRevision(rev => rev + 1)
      triggerHaptic('success')
      onConfigSaved?.()
    } catch (err) {
      notifyError(err, t.settings.resetFailed)
    }
  }

  const navGroups: OverlayNavGroup[] = useMemo(
    () => [
      ...SECTIONS.map((s, idx) => {
        const view = `config:${s.id}` as SettingsViewId

        return {
          active: activeView === view,
          icon: s.icon,
          id: view,
          label: t.settings.sections[s.id] ?? s.label,
          onSelect: () => setActiveView(view),
          sectionHeading:
            idx === 0
              ? t.settings.navGroups.general
              : s.id === 'safety'
                ? t.settings.navGroups.intelligence
                : undefined
        }
      }),
      {
        active: activeView === 'notifications',
        icon: Bell,
        id: 'notifications',
        label: t.settings.nav.notifications,
        onSelect: () => setActiveView('notifications')
      },
      {
        active: activeView === 'billing',
        icon: BarChart3,
        id: 'billing',
        label: t.settings.nav.billing,
        onSelect: () => setActiveView('billing')
      },
      {
        active: activeView === 'providers',
        children: [
          {
            active: activeView === 'providers' && providerView === 'accounts',
            icon: codiconIcon('account'),
            id: 'pview:accounts',
            label: t.settings.nav.providerAccounts,
            onSelect: () => openProviderView('accounts')
          },
          {
            active: activeView === 'providers' && providerView === 'keys',
            icon: KeyRound,
            id: 'pview:keys',
            label: t.settings.nav.providerApiKeys,
            onSelect: () => openProviderView('keys')
          },
          {
            active: activeView === 'providers' && providerView === 'custom-endpoints',
            icon: Globe,
            id: 'pview:custom-endpoints',
            label: t.settings.nav.providerCustomEndpoints,
            onSelect: () => openProviderView('custom-endpoints')
          }
        ],
        gapBefore: true,
        icon: Zap,
        id: 'providers',
        label: t.settings.nav.providers,
        onSelect: () => setActiveView('providers'),
        sectionHeading: t.settings.navGroups.connections
      },
      {
        active: activeView === 'gateway',
        icon: Globe,
        id: 'gateway',
        label: t.settings.nav.gateway,
        onSelect: () => setActiveView('gateway')
      },
      {
        active: activeView === 'keybinds',
        icon: Keyboard,
        id: 'keybinds',
        label: t.settings.nav.keybinds,
        onSelect: () => setActiveView('keybinds')
      },
      {
        active: activeView === 'keys',
        children: [
          {
            active: activeView === 'keys' && keysView === 'tools',
            icon: Wrench,
            id: 'kview:tools',
            label: t.settings.nav.keysTools,
            onSelect: () => openKeysView('tools')
          },
          {
            active: activeView === 'keys' && keysView === 'settings',
            icon: Settings2,
            id: 'kview:settings',
            label: t.settings.nav.keysSettings,
            onSelect: () => openKeysView('settings')
          }
        ],
        icon: KeyRound,
        id: 'keys',
        label: t.settings.nav.apiKeys,
        onSelect: () => setActiveView('keys')
      },
      {
        active: activeView === 'plugins',
        icon: Package,
        id: 'plugins',
        label: t.settings.nav.plugins,
        onSelect: () => setActiveView('plugins')
      },
      {
        active: activeView === 'sessions',
        icon: Archive,
        id: 'sessions',
        label: t.settings.nav.archivedChats,
        onSelect: () => setActiveView('sessions')
      },
      {
        active: activeView === 'about',
        gapBefore: true,
        icon: Info,
        id: 'about',
        label: t.settings.nav.about,
        onSelect: () => setActiveView('about'),
        sectionHeading: t.settings.navGroups.system
      }
    ],
    [activeView, keysView, providerView, t, setActiveView, openProviderView, openKeysView]
  )

  const navFooter = (
    <>
      <Tip label={t.settings.exportConfig}>
        <OverlayIconButton aria-label={t.settings.exportConfig} onClick={() => void exportConfig()}>
          <Download />
        </OverlayIconButton>
      </Tip>
      <Tip label={t.settings.importConfig}>
        <OverlayIconButton
          aria-label={t.settings.importConfig}
          onClick={() => {
            triggerHaptic('open')
            importInputRef.current?.click()
          }}
        >
          <Upload />
        </OverlayIconButton>
      </Tip>
      <Tip label={t.settings.resetToDefaults}>
        <OverlayIconButton
          aria-label={t.settings.resetToDefaults}
          className="hover:text-destructive"
          onClick={() => {
            triggerHaptic('warning')
            void resetConfig()
          }}
        >
          <RefreshCw />
        </OverlayIconButton>
      </Tip>
    </>
  )

  return (
    <OverlayView closeLabel={t.settings.closeSettings} onClose={onClose}>
      <input
        accept=".json,application/json"
        className="hidden"
        onChange={handleImport}
        ref={importInputRef}
        type="file"
      />
      <OverlaySplitLayout>
        <OverlayNav footer={navFooter} groups={navGroups} />

        <OverlayMain className="px-0 pb-0">
          <div className="hermes-tab-reveal flex min-h-0 flex-1 flex-col overflow-hidden">
            {activeView === 'config:appearance' ? (
              <AppearanceSettings configRevision={configRevision} />
            ) : activeView === 'about' ? (
              <AboutSettings />
            ) : activeView === 'gateway' ? (
              <GatewaySettings />
            ) : activeView === 'keybinds' ? (
              <KeybindSettings />
            ) : activeView.startsWith('config:') ? (
              <ConfigSettings
                activeSectionId={activeView.slice('config:'.length)}
                key={configRevision}
                onConfigSaved={onConfigSaved}
                onMainModelChanged={onMainModelChanged}
              />
            ) : activeView === 'providers' ? (
              <ProvidersSettings
                onClose={onClose}
                onConfigSaved={onConfigSaved}
                onMainModelChanged={onMainModelChanged}
                onViewChange={setProviderView}
                view={providerView}
              />
            ) : activeView === 'keys' ? (
              <KeysSettings view={keysView} />
            ) : activeView === 'notifications' ? (
              <NotificationsSettings />
            ) : activeView === 'billing' ? (
              <BillingSettings />
            ) : activeView === 'plugins' ? (
              <PluginsSettings />
            ) : (
              <SessionsSettings />
            )}
          </div>
        </OverlayMain>
      </OverlaySplitLayout>
    </OverlayView>
  )
}

export { SettingsView as SettingsPage }
