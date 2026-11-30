import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'

import { LanguageSwitcher } from '@/components/language-switcher'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/search-field'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Tip } from '@/components/ui/tooltip'
import type { DesktopMarketplaceSearchItem } from '@/global'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { Check, Download, Loader2, Palette, Trash2 } from '@/lib/icons'
import { selectableCardClass } from '@/lib/selectable-card'
import { normalize } from '@/lib/text'
import { cn } from '@/lib/utils'
import { $backdrop, setBackdrop } from '@/store/backdrop'
import {
  $chatWidth,
  CHAT_WIDTH_DEFAULT,
  CHAT_WIDTH_FULL,
  CHAT_WIDTH_MAX,
  CHAT_WIDTH_MIN,
  CHAT_WIDTH_PRESETS,
  CHAT_WIDTH_STEP,
  type ChatWidthPreset,
  setChatWidth
} from '@/store/chat-width'
import { $embedAllowed, $embedMode, clearEmbedAllowed, type EmbedMode, setEmbedMode } from '@/store/embed-consent'
import {
  $fontSize,
  FONT_SIZE_DEFAULT,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  FONT_SIZE_PRESETS,
  FONT_SIZE_STEP,
  type FontSizePreset,
  setFontSize
} from '@/store/font-size'
import { $activeGatewayProfile, $profiles, normalizeProfileKey } from '@/store/profile'
import { $reactionsEnabled, setReactionsEnabled } from '@/store/reactions-enabled'
import { $titlebarAlign, setTitlebarAlign, TITLEBAR_ALIGN_OPTIONS, type TitlebarAlign } from '@/store/titlebar-align'
import { $toolViewMode, setToolViewMode } from '@/store/tool-view'
import { $translucency, setTranslucency } from '@/store/translucency'
import { $zoomPercent, setZoomPercent } from '@/store/zoom'
import { chromeBackground, getBaseColors, useTheme } from '@/themes/context'
import { installVscodeThemeFromMarketplace } from '@/themes/install'
import type { DesktopTheme } from '@/themes/types'
import { $marketplaceInstalls, contributedThemes, isUserTheme, removeUserTheme } from '@/themes/user-themes'

import { MODE_OPTIONS } from './constants'
import { PetSettings } from './pet-settings'
import { ListRow, SectionHeading, SettingsContent } from './primitives'
import { TerminalFontSetting } from './terminal-font-setting'

function ThemePreview({ name, mode }: { name: string; mode: 'light' | 'dark' }) {
  // Preview in the *current* mode: the dark palette in Dark, and the light
  // palette in Light — synthesizing one for dark-only themes — so every card
  // tracks the Light/Dark toggle, exactly like the app itself does.
  const c = getBaseColors(name, mode)
  const isPrismCatgirl = name === 'prism-catgirl'
  const isGeminiPrism = name === 'gemini-prism'
  const dark = mode === 'dark'

  if (isPrismCatgirl) {
    const auroraBg = dark
      ? `radial-gradient(circle at 12% 18%, rgba(92,148,255,0.42), transparent 56%), radial-gradient(circle at 86% 24%, rgba(164,122,255,0.38), transparent 54%), radial-gradient(circle at 74% 88%, rgba(255,142,208,0.34), transparent 54%), ${c.background}`
      : 'radial-gradient(circle at 14% 16%, rgba(132,190,255,0.52), transparent 56%), radial-gradient(circle at 84% 20%, rgba(176,240,224,0.48), transparent 52%), radial-gradient(circle at 76% 86%, rgba(226,178,255,0.52), transparent 56%), #f2f6ff'

    const prismLine = 'linear-gradient(90deg, #5da0ff, #54d6b6, #a87ef8, #ef7ec8)'

    return (
      <div
        className="relative h-20 overflow-hidden rounded-xl border shadow-xs"
        data-theme-preview={name}
        style={{ background: auroraBg, borderColor: dark ? 'rgba(155,176,255,0.32)' : 'rgba(130,158,235,0.38)' }}
      >
        <div className="h-[2px] w-full" style={{ backgroundImage: prismLine }} />
        <div className="flex h-[calc(100%-2px)] gap-1.5 p-1.5">
          <div className="flex w-10 flex-col gap-1 pt-0.5">
            <div className="h-2.5 w-full rounded-md" style={{ backgroundImage: prismLine, opacity: 0.72 }} />
            <div
              className="h-1.5 w-7 rounded-full"
              style={{ backgroundColor: dark ? 'rgba(220,232,255,0.4)' : 'rgba(52,62,110,0.28)' }}
            />
            <div
              className="h-1.5 w-8 rounded-full"
              style={{ backgroundColor: dark ? 'rgba(220,232,255,0.25)' : 'rgba(52,62,110,0.18)' }}
            />
          </div>
          <div
            className="flex flex-1 flex-col gap-1.5 rounded-lg border p-2"
            style={{
              backgroundColor: dark ? 'rgba(18,22,52,0.58)' : 'rgba(255,255,255,0.72)',
              borderColor: dark ? 'rgba(170,192,255,0.26)' : 'rgba(92,138,228,0.34)'
            }}
          >
            <div
              className="h-2 w-14 rounded-full"
              style={{ backgroundColor: dark ? '#eef4ff' : '#262354', opacity: 0.88 }}
            />
            <div
              className="h-1.5 w-20 rounded-full"
              style={{ backgroundColor: dark ? '#b8c4ec' : '#6b729c', opacity: 0.65 }}
            />
            <div className="mt-auto flex items-center justify-between gap-1.5">
              <div className="flex items-center gap-1">
                <span className="size-2 rounded-full" style={{ backgroundColor: '#6e9fee' }} />
                <span className="size-2 rounded-full" style={{ backgroundColor: '#67d4bc' }} />
                <span className="size-2 rounded-full" style={{ backgroundColor: '#b492e0' }} />
              </div>
              <div className="h-3.5 w-14 rounded-full p-[1px]" style={{ backgroundImage: prismLine }}>
                <div
                  className="h-full w-full rounded-full"
                  style={{ backgroundColor: dark ? 'rgba(20,24,54,0.92)' : 'rgba(255,255,255,0.92)' }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const accentBar = isGeminiPrism
    ? 'linear-gradient(90deg, #4285f4, #38d9f5, #ffe169, #ff78c4, #9b7bff)'
    : undefined

  const ambientGlow = isGeminiPrism
    ? dark
      ? 'radial-gradient(circle at 90% 14%, rgba(56,217,245,0.22), transparent 52%), radial-gradient(circle at 14% 92%, rgba(155,123,255,0.22), transparent 50%)'
      : 'radial-gradient(circle at 90% 14%, rgba(66,133,244,0.16), transparent 52%), radial-gradient(circle at 14% 92%, rgba(255,120,196,0.14), transparent 50%)'
    : undefined

  const surfaceBg = chromeBackground(c.background, dark)

  const swatchCandidates = [
    c.primary,
    c.midground && c.midground !== c.primary ? c.midground : c.ring,
    c.composerRing ?? c.secondaryForeground ?? c.destructive,
    c.secondaryForeground,
    c.destructive,
    c.mutedForeground,
    c.foreground
  ]

  const swatchDots: string[] = []

  for (const candidate of swatchCandidates) {
    if (!candidate) {
      continue
    }

    const key = candidate.trim().toLowerCase()

    if (!swatchDots.some(existing => existing.trim().toLowerCase() === key)) {
      swatchDots.push(candidate)
    }

    if (swatchDots.length === 3) {
      break
    }
  }

  return (
    <div
      className="relative h-20 overflow-hidden rounded-xl border shadow-xs"
      data-theme-preview={name}
      style={{ backgroundColor: surfaceBg, backgroundImage: ambientGlow, borderColor: c.border }}
    >
      {accentBar && <div className="h-[2px] w-full" style={{ backgroundImage: accentBar }} />}
      <div className={cn('flex', accentBar ? 'h-[calc(100%-2px)]' : 'h-full')}>
        <div
          className="flex w-12 flex-col gap-1.5 border-r p-2"
          style={{
            backgroundColor: c.sidebarBackground ?? c.muted,
            borderColor: c.sidebarBorder ?? c.border
          }}
        >
          <div className="h-2 w-full rounded-full opacity-80" style={{ backgroundColor: c.primary }} />
          <div className="h-1.5 w-6 rounded-full opacity-35" style={{ backgroundColor: c.mutedForeground }} />
          <div className="h-1.5 w-7 rounded-full opacity-25" style={{ backgroundColor: c.mutedForeground }} />
        </div>
        <div className="flex flex-1 flex-col gap-1.5 p-2.5">
          <div className="h-2 w-16 rounded-full" style={{ backgroundColor: c.foreground }} />
          <div className="h-1.5 w-24 rounded-full opacity-70" style={{ backgroundColor: c.mutedForeground }} />
          <div className="mt-auto flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              {swatchDots.map((color, index) => (
                <span className="size-2 rounded-full" key={index} style={{ backgroundColor: color }} />
              ))}
            </div>
            <div
              className="h-4 w-14 rounded-full border"
              style={{
                backgroundColor: c.userBubble ?? c.muted,
                borderColor: c.composerRing ?? (dark ? c.userBubbleBorder : c.ring) ?? c.border
              }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

// UI scale presets, as zoom percentages. 100 is Chromium's actual-size
// baseline; includes 80/85 so compact Windows HiDPI zoom levels stay highlighted.
const UI_SCALE_PRESETS = ['80', '85', '90', '100', '110', '125', '150'] as const

type UiScalePreset = (typeof UI_SCALE_PRESETS)[number]

function matchUiScalePreset(percent: number): UiScalePreset | null {
  return UI_SCALE_PRESETS.find(preset => Number(preset) === percent) ?? null
}

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value), delayMs)

    return () => clearTimeout(handle)
  }, [value, delayMs])

  return debounced
}

const compactNumber = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

/**
 * Live VS Code Marketplace theme search (the same backend as the Cmd-K "Install
 * theme…" page). Renders below the local grid when there's a query: each row
 * downloads + converts + installs via `installVscodeThemeFromMarketplace` and
 * activates it. Extensions already imported locally are marked installed.
 */
function MarketplaceThemeResults({
  query,
  installs,
  onInstalled
}: {
  query: string
  installs: ReadonlyMap<string, DesktopTheme>
  onInstalled: (name: string) => void
}) {
  const { t } = useI18n()
  const copy = t.commandCenter.installTheme
  const debounced = useDebounced(query.trim(), 300)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const search = useQuery({
    enabled: debounced.length > 0,
    queryFn: () => window.hermesDesktop?.themes?.searchMarketplace(debounced) ?? Promise.resolve([]),
    queryKey: ['marketplace-themes-settings', debounced],
    staleTime: 5 * 60 * 1000
  })

  // Already installed → just re-activate it; never re-download what we have.
  const select = (item: DesktopMarketplaceSearchItem) => {
    const owned = installs.get(item.extensionId)

    if (owned) {
      triggerHaptic('crisp')
      onInstalled(owned.name)

      return
    }

    void install(item)
  }

  const install = async (item: DesktopMarketplaceSearchItem) => {
    if (installingId) {
      return
    }

    setInstallingId(item.extensionId)
    setError(null)

    try {
      const theme = await installVscodeThemeFromMarketplace(item.extensionId)

      triggerHaptic('crisp')
      onInstalled(theme.name)
    } catch (e) {
      setError(e instanceof Error ? e.message : copy.error)
    } finally {
      setInstallingId(null)
    }
  }

  if (!debounced) {
    return null
  }

  const header = (
    <p className="mb-2 mt-4 text-[length:var(--conversation-caption-font-size)] font-medium text-(--ui-text-tertiary)">
      {t.settings.appearanceExtras.fromMarketplace}
    </p>
  )

  if (search.isLoading) {
    return (
      <>
        {header}
        <p className="flex items-center gap-2 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
          <Loader2 className="size-3.5 animate-spin" />
          {copy.loading}
        </p>
      </>
    )
  }

  if (search.isError) {
    return (
      <>
        {header}
        <p className="text-[length:var(--conversation-caption-font-size)] text-(--ui-red)">{copy.error}</p>
      </>
    )
  }

  const results = search.data ?? []

  if (results.length === 0) {
    return (
      <>
        {header}
        <p className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">{copy.empty}</p>
      </>
    )
  }

  return (
    <>
      {header}
      {error && <p className="mb-2 text-[length:var(--conversation-caption-font-size)] text-(--ui-red)">{error}</p>}
      <div className="grid gap-2 sm:grid-cols-2">
        {results.map(item => {
          const busy = installingId === item.extensionId
          const done = installs.has(item.extensionId)

          return (
            <button
              className={cn(
                'flex items-center gap-2.5 px-2.5 py-2 text-left disabled:opacity-60',
                selectableCardClass({ prominent: done })
              )}
              disabled={Boolean(installingId) && !busy}
              key={item.extensionId}
              onClick={() => select(item)}
              type="button"
            >
              <Palette className="size-4 shrink-0 text-(--ui-text-tertiary)" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[length:var(--conversation-text-font-size)] font-medium">
                  {item.displayName}
                </span>
                <span className="block truncate text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                  {item.publisher}
                  {item.installs > 0 ? ` · ${copy.installs(compactNumber.format(item.installs))}` : ''}
                </span>
              </span>
              <span className="shrink-0 text-(--ui-text-tertiary)">
                {busy ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : done ? (
                  <Check className="size-4 text-(--ui-green)" />
                ) : (
                  <Download className="size-4" />
                )}
              </span>
            </button>
          )
        })}
      </div>
    </>
  )
}

const CHAT_WIDTH_SLIDER_MAX = CHAT_WIDTH_MAX + CHAT_WIDTH_STEP

function ChatWidthSetting() {
  const { t } = useI18n()
  const ae = t.settings.appearanceExtras
  const chatWidth = useStore($chatWidth)

  const chatWidthOptions = useMemo(
    () =>
      CHAT_WIDTH_PRESETS.map(preset => ({
        id: preset,
        label:
          preset === '720'
            ? ae.chatWidthPresets['720']
            : preset === '832'
              ? ae.chatWidthPresets['832']
              : preset === '976'
                ? ae.chatWidthPresets['976']
                : preset === '1136'
                  ? ae.chatWidthPresets['1136']
                  : ae.chatWidthPresets.full
      })),
    [ae.chatWidthPresets]
  )

  const matchedChatWidthPreset = (CHAT_WIDTH_PRESETS.find(preset => Number(preset) === chatWidth) ??
    null) as ChatWidthPreset | null

  const sliderValue = chatWidth === CHAT_WIDTH_FULL ? CHAT_WIDTH_SLIDER_MAX : chatWidth
  const valueLabel = chatWidth === CHAT_WIDTH_FULL ? ae.chatWidthPresets.full : `${chatWidth}px`
  const isDefault = chatWidth === CHAT_WIDTH_DEFAULT

  return (
    <ListRow
      below={
        <div className="mt-2.5 flex items-center gap-3">
          <input
            aria-label={ae.chatWidthAria}
            aria-valuetext={valueLabel}
            className="h-1 flex-1 cursor-pointer appearance-none rounded-full bg-(--ui-stroke-tertiary)"
            max={CHAT_WIDTH_SLIDER_MAX}
            min={CHAT_WIDTH_MIN}
            onChange={event => {
              const next = Number(event.target.value)
              setChatWidth(next >= CHAT_WIDTH_SLIDER_MAX ? CHAT_WIDTH_FULL : next)
            }}
            step={CHAT_WIDTH_STEP}
            style={{ accentColor: 'var(--dt-primary)' }}
            type="range"
            value={sliderValue}
          />
          <span className="w-12 shrink-0 text-right text-[length:var(--conversation-caption-font-size)] tabular-nums text-(--ui-text-secondary)">
            {valueLabel}
          </span>
          <Button
            className={cn(isDefault && 'invisible pointer-events-none')}
            disabled={isDefault}
            onClick={() => {
              triggerHaptic('selection')
              setChatWidth(CHAT_WIDTH_DEFAULT)
            }}
            size="inline"
            tabIndex={isDefault ? -1 : 0}
            variant="text"
          >
            {ae.reset}
          </Button>
        </div>
      }
      description={ae.chatWidthDesc}
      title={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{ae.chatWidthTitle}</span>
          <SegmentedControl
            onChange={id => {
              triggerHaptic('selection')
              setChatWidth(Number(id))
            }}
            options={chatWidthOptions}
            value={matchedChatWidthPreset ?? ('' as ChatWidthPreset)}
          />
        </div>
      }
      wide
    />
  )
}

function FontSizeSetting() {
  const { t } = useI18n()
  const ae = t.settings.appearanceExtras
  const fontSize = useStore($fontSize)

  const fontSizeOptions = useMemo(
    () =>
      FONT_SIZE_PRESETS.map(preset => ({
        id: preset,
        label: `${preset}px`
      })),
    []
  )

  const matchedFontSizePreset = (FONT_SIZE_PRESETS.find(preset => Number(preset) === fontSize) ??
    null) as FontSizePreset | null

  const isDefault = fontSize === FONT_SIZE_DEFAULT

  return (
    <ListRow
      below={
        <div className="mt-2.5 flex items-center gap-3">
          <input
            aria-label={ae.fontSizeAria}
            aria-valuetext={`${fontSize}px`}
            className="h-1 flex-1 cursor-pointer appearance-none rounded-full bg-(--ui-stroke-tertiary)"
            max={FONT_SIZE_MAX}
            min={FONT_SIZE_MIN}
            onChange={event => {
              setFontSize(Number(event.target.value))
            }}
            step={FONT_SIZE_STEP}
            style={{ accentColor: 'var(--dt-primary)' }}
            type="range"
            value={fontSize}
          />
          <span className="w-12 shrink-0 text-right text-[length:var(--conversation-caption-font-size)] tabular-nums text-(--ui-text-secondary)">
            {fontSize}px
          </span>
          <Button
            className={cn(isDefault && 'invisible pointer-events-none')}
            disabled={isDefault}
            onClick={() => {
              triggerHaptic('selection')
              setFontSize(FONT_SIZE_DEFAULT)
            }}
            size="inline"
            tabIndex={isDefault ? -1 : 0}
            variant="text"
          >
            {ae.reset}
          </Button>
        </div>
      }
      description={ae.fontSizeDesc}
      title={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{ae.fontSizeTitle}</span>
          <SegmentedControl
            onChange={id => {
              triggerHaptic('selection')
              setFontSize(Number(id))
            }}
            options={fontSizeOptions}
            value={matchedFontSizePreset ?? ('' as FontSizePreset)}
          />
        </div>
      }
      wide
    />
  )
}

export function AppearanceSettings({ configRevision }: { configRevision?: number } = {}) {
  const { t, isSavingLocale } = useI18n()
  const ae = t.settings.appearanceExtras
  const { themeName, mode, resolvedMode, availableThemes, setTheme, setMode } = useTheme()
  const toolViewMode = useStore($toolViewMode)
  const zoomPercent = useStore($zoomPercent)
  const titlebarAlign = useStore($titlebarAlign)
  const embedMode = useStore($embedMode)
  const embedAllowed = useStore($embedAllowed)
  const translucency = useStore($translucency)
  const reactionsEnabled = useStore($reactionsEnabled)
  const backdrop = useStore($backdrop)
  const installs = useStore($marketplaceInstalls)
  const profiles = useStore($profiles)
  const activeProfileKey = normalizeProfileKey(useStore($activeGatewayProfile))
  const a = t.settings.appearance
  const pluginThemes = useMemo(() => new Set(contributedThemes().map(item => item.name)), [])

  const [query, setQuery] = useState('')

  // One box does double duty: filter installed themes live (below), and run a
  // name search against the VS Code Marketplace (the Cmd-K "Install theme…"
  // backend) for anything not already installed.
  const needle = normalize(query)

  const filteredThemes = useMemo(
    () =>
      availableThemes
        .filter(theme => {
          if (!needle) {
            return true
          }

          const localizedDesc = ae.themeDescriptions[theme.name] ?? ''

          return (
            theme.label.toLowerCase().includes(needle) ||
            theme.name.toLowerCase().includes(needle) ||
            theme.description.toLowerCase().includes(needle) ||
            localizedDesc.toLowerCase().includes(needle)
          )
        })
        // Active theme first; stable sort keeps the rest in their original order.
        .sort((left, right) => Number(right.name === themeName) - Number(left.name === themeName)),
    [ae.themeDescriptions, availableThemes, needle, themeName]
  )

  // Themes save per profile. Surface that only when the user actually has more
  // than one profile (single-profile installs never see the distinction).
  const showProfileNote = profiles.length > 1

  const activeProfileName =
    profiles.find(profile => normalizeProfileKey(profile.name) === activeProfileKey)?.name ?? activeProfileKey

  const modeOptions = MODE_OPTIONS.map(({ id, icon }) => ({ icon, id, label: t.settings.modeOptions[id].label }))

  const toolOptions = [
    { id: 'product', label: a.product },
    { id: 'technical', label: a.technical }
  ] as const

  const embedOptions = [
    { id: 'ask', label: a.embedsAsk },
    { id: 'always', label: a.embedsAlways },
    { id: 'off', label: a.embedsOff }
  ] as const satisfies readonly { id: EmbedMode; label: string }[]

  const uiScaleOptions = UI_SCALE_PRESETS.map(preset => ({ id: preset, label: `${preset}%` }))

  const titlebarAlignOptions = TITLEBAR_ALIGN_OPTIONS.map(opt => ({
    id: opt,
    label: ae.titlebarAlignOptions[opt]
  }))

  const matchedScalePreset = matchUiScalePreset(zoomPercent)

  return (
    <SettingsContent>
      <div>
        <SectionHeading icon={Palette} title={a.title} />
        <p className="max-w-2xl text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
          {a.intro}
        </p>

        <div className="mt-2">
          <ListRow
            action={<LanguageSwitcher />}
            description={isSavingLocale ? t.language.saving : t.language.description}
            title={t.language.label}
          />

          <ListRow
            below={
              <>
                {/* One search box: filters your installed themes (the grid)
                    and live-searches the VS Code Marketplace below. */}
                <div className="mt-3">
                  <SearchField
                    containerClassName="w-full"
                    onChange={setQuery}
                    placeholder={ae.searchThemesPlaceholder}
                    value={query}
                  />
                </div>

                {/* Single-scroll layout owned by SettingsContent (no nested scroll trap). */}
                <div className="mt-3">
                  {filteredThemes.length === 0 ? (
                    needle ? (
                      <p className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                        {ae.noMatchingThemes(query.trim())}
                      </p>
                    ) : null
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                      {filteredThemes.map(theme => {
                        const active = themeName === theme.name
                        const removable = isUserTheme(theme.name) && !pluginThemes.has(theme.name)
                        const localizedDesc = ae.themeDescriptions[theme.name] ?? theme.description

                        return (
                          <div className="group relative" key={theme.name}>
                            <button
                              aria-pressed={active}
                              className={cn(
                                'flex h-full w-full flex-col p-2 text-left',
                                selectableCardClass({ active, prominent: true })
                              )}
                              onClick={() => {
                                triggerHaptic('crisp')
                                setTheme(theme.name)
                              }}
                              type="button"
                            >
                              <ThemePreview mode={resolvedMode} name={theme.name} />
                              <div className="mt-2.5 px-1">
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="truncate text-[length:var(--conversation-text-font-size)] font-medium">
                                    {theme.label}
                                  </span>
                                  {active && (
                                    <span className="shrink-0 rounded-full border border-primary/30 bg-primary/15 px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[color-mix(in_srgb,var(--theme-primary)_78%,var(--ui-base))] dark:text-primary">
                                      {ae.active}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 line-clamp-2 text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
                                  {localizedDesc}
                                </div>
                              </div>
                            </button>
                            {removable && (
                              <Tip label={a.removeTheme}>
                                <button
                                  aria-label={a.removeTheme}
                                  className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-md bg-(--ui-bg-elevated)/80 text-(--ui-text-tertiary) opacity-0 backdrop-blur-sm transition hover:text-(--ui-red) focus-visible:opacity-100 group-hover:opacity-100"
                                  onClick={() => {
                                    triggerHaptic('crisp')
                                    removeUserTheme(theme.name)

                                    // Re-normalize off the now-missing skin → default.
                                    if (active) {
                                      setTheme(theme.name)
                                    }
                                  }}
                                  type="button"
                                >
                                  <Trash2 className="size-3.5" />
                                </button>
                              </Tip>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <MarketplaceThemeResults installs={installs} onInstalled={name => setTheme(name)} query={query} />
                </div>
                {showProfileNote && (
                  <p className="mt-3 text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
                    {a.themeProfileNote(activeProfileName)}
                  </p>
                )}
              </>
            }
            description={a.themeDesc}
            title={
              <div className="flex items-center justify-between gap-3">
                <span>{a.themeTitle}</span>
                <SegmentedControl
                  onChange={id => {
                    triggerHaptic('crisp')
                    setMode(id)
                  }}
                  options={modeOptions}
                  value={mode}
                />
              </div>
            }
            wide
          />

          <ListRow
            action={
              <SegmentedControl
                onChange={id => {
                  triggerHaptic('selection')
                  setZoomPercent(Number(id))
                }}
                options={uiScaleOptions}
                value={matchedScalePreset ?? ('' as UiScalePreset)}
              />
            }
            description={a.uiScaleDesc(zoomPercent)}
            title={a.uiScaleTitle}
          />

          <ChatWidthSetting />

          <FontSizeSetting />

          <ListRow
            action={
              <SegmentedControl
                onChange={id => {
                  triggerHaptic('selection')
                  setTitlebarAlign(id as TitlebarAlign)
                }}
                options={titlebarAlignOptions}
                value={titlebarAlign}
              />
            }
            description={ae.titlebarAlignDesc}
            title={ae.titlebarAlignTitle}
          />

          <TerminalFontSetting key={configRevision} />

          <ListRow
            action={
              <div className="flex items-center gap-3">
                <input
                  aria-label={a.translucencyTitle}
                  className="h-1 w-40 cursor-pointer appearance-none rounded-full bg-(--ui-stroke-tertiary)"
                  max={100}
                  min={0}
                  onChange={event => {
                    triggerHaptic('selection')
                    setTranslucency(Number(event.target.value))
                  }}
                  step={5}
                  style={{ accentColor: 'var(--dt-primary)' }}
                  type="range"
                  value={translucency}
                />
                <span className="w-9 text-right text-[length:var(--conversation-caption-font-size)] tabular-nums text-(--ui-text-tertiary)">
                  {translucency}%
                </span>
              </div>
            }
            description={a.translucencyDesc}
            title={a.translucencyTitle}
          />

          <ListRow
            action={
              <SegmentedControl
                onChange={id => {
                  triggerHaptic('selection')
                  setBackdrop(id === 'on')
                }}
                options={[
                  { id: 'off', label: t.common.off },
                  { id: 'on', label: t.common.on }
                ]}
                value={backdrop ? 'on' : 'off'}
              />
            }
            description={a.backdropDesc}
            title={a.backdropTitle}
          />

          <ListRow
            action={
              <SegmentedControl
                onChange={id => {
                  triggerHaptic('selection')
                  setReactionsEnabled(id === 'on')
                }}
                options={[
                  { id: 'off', label: t.common.off },
                  { id: 'on', label: t.common.on }
                ]}
                value={reactionsEnabled ? 'on' : 'off'}
              />
            }
            description={a.reactionsDesc}
            title={a.reactionsTitle}
          />

          <ListRow
            action={
              <SegmentedControl
                onChange={id => {
                  triggerHaptic('selection')
                  setToolViewMode(id)
                }}
                options={toolOptions}
                value={toolViewMode}
              />
            }
            description={a.toolViewDesc}
            title={a.toolViewTitle}
          />

          <ListRow
            action={
              <div className="flex flex-col items-end gap-1.5">
                <SegmentedControl
                  onChange={id => {
                    triggerHaptic('selection')
                    setEmbedMode(id)
                  }}
                  options={embedOptions}
                  value={embedMode}
                />
                {embedAllowed.length > 0 && (
                  <Button
                    onClick={() => {
                      triggerHaptic('selection')
                      clearEmbedAllowed()
                    }}
                    size="inline"
                    variant="text"
                  >
                    {a.embedsReset(embedAllowed.length)}
                  </Button>
                )}
              </div>
            }
            description={a.embedsDesc}
            title={a.embedsTitle}
          />
        </div>
      </div>

      <div className="mt-6">
        <PetSettings />
      </div>
    </SettingsContent>
  )
}
