import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import type * as React from 'react'
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'

import { ArchiveSkillConfirmDialog } from '@/app/learning/archive-skill-confirm-dialog'
import { PageLoader } from '@/components/page-loader'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { CountSkeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tip } from '@/components/ui/tooltip'
import {
  editLearningNode,
  getLearningNode,
  getSkillContent,
  getSkills,
  getToolsets,
  getUsageAnalytics,
  setSkillEnabled,
  setToolsetEnabled
} from '@/hermes'
import { useI18n } from '@/i18n'
import { localizeToolset } from '@/i18n/catalogs'
import type { Locale } from '@/i18n/types'
import { isDesktopToolsetVisible } from '@/lib/desktop-toolsets'
import { normalizeDisplayPath } from '@/lib/display-path'
import { compactNumber } from '@/lib/format'
import { queryClient, writeCache } from '@/lib/query-client'
import { invalidateSlashCompletions } from '@/lib/slash-completion-cache'
import { normalize } from '@/lib/text'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $gateway } from '@/store/gateway'
import { notify, notifyError } from '@/store/notifications'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import type { SkillInfo, ToolsetInfo } from '@/types/hermes'

import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'
import { useRefreshHotkey } from '../hooks/use-refresh-hotkey'
import { useRouteEnumParam } from '../hooks/use-route-enum-param'
import {
  CapRow,
  DetailColumn,
  DetailPane,
  ListColumn,
  ListStrip,
  ListStripButton,
  ListStripMenu,
  type ListStripMenuToggle,
  MasterDetail,
  ToolChip
} from '../master-detail'
import { PanelEmpty, PanelPill } from '../overlays/panel'
import { PageSearchShell } from '../page-search-shell'
import { SETTINGS_ROUTE } from '../routes'
import { asText, includesQuery, prettyName, toolNames, toolsetDisplayLabel } from '../settings/helpers'
import type { SetStatusbarItemGroup } from '../shell/statusbar-controls'

import { $skillsSortDesc, $toolsetsSortDesc } from './store'

const LazyCodeEditor = lazy(() =>
  import('@/components/chat/code-editor').then(module => ({ default: module.CodeEditor }))
)

const LazyMcpTab = lazy(() => import('./mcp-tab').then(module => ({ default: module.McpTab })))
const LazySkillsHub = lazy(() => import('./hub').then(module => ({ default: module.SkillsHub })))

const LazyComputerUsePanel = lazy(() =>
  import('../settings/computer-use-panel').then(module => ({ default: module.ComputerUsePanel }))
)

const LazyTerminalBackendPanel = lazy(() =>
  import('../settings/terminal-backend-panel').then(module => ({ default: module.TerminalBackendPanel }))
)

const LazyToolsetConfigPanel = lazy(() =>
  import('../settings/toolset-config-panel').then(module => ({ default: module.ToolsetConfigPanel }))
)

const SKILLS_MODES = ['skills', 'toolsets', 'mcp', 'hub'] as const

// Skills + toolsets live in the RQ cache so switching tabs/pages paints the
// cached lists instantly (no reload flash) and mount only fires a deduped
// background refetch. A profile swap globally invalidates (see store/profile),
// so these plain keys refetch against the new backend automatically.
const SKILLS_QUERY_KEY = ['skills-list'] as const
const TOOLSETS_QUERY_KEY = ['toolsets-list'] as const

// Optimistic write-through: toggles/bulk/archive repaint instantly; the next
// background refetch reconciles with the backend.
const setSkills = writeCache<SkillInfo[]>(SKILLS_QUERY_KEY)
const setToolsets = writeCache<ToolsetInfo[]>(TOOLSETS_QUERY_KEY)

// Per-tool call counts come from a 365-day message scan — heavy, and purely
// cosmetic (Toolsets usage badges). Cache the result module-wide with a TTL so
// bouncing between tabs/pages doesn't re-run the scan every time. Keyed by
// profile: analytics are profile-scoped, so a switch must not show the previous
// profile's counts. `useRefreshHotkey` still forces a fresh pull.
const TOOL_CALLS_TTL_MS = 10 * 60 * 1000
const toolCallsCache = new Map<string, { at: number; value: Record<string, number> }>()

async function loadToolCalls(force = false): Promise<Record<string, number>> {
  const key = normalizeProfileKey($activeGatewayProfile.get())
  const cached = toolCallsCache.get(key)

  if (!force && cached && Date.now() - cached.at < TOOL_CALLS_TTL_MS) {
    return cached.value
  }

  const analytics = await getUsageAnalytics(365)

  const value = Object.fromEntries((analytics.tools ?? []).map(e => [e.tool, e.count]))

  // Only cache if the active profile hasn't changed during the request — else a
  // switch mid-flight would file this result under the wrong profile's key.
  if (normalizeProfileKey($activeGatewayProfile.get()) === key) {
    toolCallsCache.set(key, { at: Date.now(), value })
  }

  return value
}

const usageOf = (skill: SkillInfo): number => (typeof skill.usage === 'number' ? skill.usage : 0)

const categoryFor = (skill: SkillInfo): string => asText(skill.category) || 'general'

function categoryLabel(category: string, categories: Record<string, string>): string {
  return categories[category.trim().toLowerCase()] ?? prettyName(category)
}

function localizedToolsetCopy(toolset: ToolsetInfo, locale: Locale): { description: string; label: string } {
  return localizeToolset(
    toolset.name,
    { description: asText(toolset.description), label: toolsetDisplayLabel(toolset) },
    locale
  )
}

function filteredSkills(
  skills: SkillInfo[],
  query: string,
  desc: boolean,
  categories: Record<string, string>
): SkillInfo[] {
  const q = normalize(query)
  const sign = desc ? 1 : -1

  return skills
    .filter(
      skill =>
        !q ||
        includesQuery(skill.name, q) ||
        includesQuery(skill.description, q) ||
        includesQuery(skill.category, q) ||
        includesQuery(categoryLabel(categoryFor(skill), categories), q)
    )
    .sort((a, b) => sign * (usageOf(b) - usageOf(a)) || asText(a.name).localeCompare(asText(b.name)))
}

const toolsetCalls = (toolset: ToolsetInfo, toolCalls: Record<string, number>): number =>
  toolNames(toolset).reduce((sum, name) => sum + (toolCalls[name] ?? 0), 0)

function filteredToolsets(
  toolsets: ToolsetInfo[],
  query: string,
  toolCalls: Record<string, number>,
  desc: boolean,
  locale: Locale
): ToolsetInfo[] {
  const q = normalize(query)
  const sign = desc ? 1 : -1

  return toolsets
    .filter(toolset => {
      if (!isDesktopToolsetVisible(toolset.name)) {
        return false
      }

      if (!q) {
        return true
      }

      const localized = localizedToolsetCopy(toolset, locale)

      return (
        includesQuery(toolset.name, q) ||
        includesQuery(toolsetDisplayLabel(toolset), q) ||
        includesQuery(localized.label, q) ||
        includesQuery(toolset.description, q) ||
        includesQuery(localized.description, q) ||
        toolNames(toolset).some(name => includesQuery(name, q))
      )
    })
    .sort(
      (a, b) =>
        sign * (toolsetCalls(b, toolCalls) - toolsetCalls(a, toolCalls)) ||
        localizedToolsetCopy(a, locale).label.localeCompare(localizedToolsetCopy(b, locale).label)
    )
}

const visibleToolsetCount = (toolsets: ToolsetInfo[]) => toolsets.filter(ts => isDesktopToolsetVisible(ts.name)).length

interface SkillsViewProps extends React.ComponentProps<'section'> {
  setStatusbarItemGroup?: SetStatusbarItemGroup
}

export function SkillsView({ setStatusbarItemGroup: _setStatusbarItemGroup, ...props }: SkillsViewProps) {
  const { locale, t } = useI18n()
  const [mode, setMode] = useRouteEnumParam('tab', SKILLS_MODES, 'skills')
  // $gateway only feeds the MCP tab — gate the subscription so Skills/Toolsets/Hub
  // tabs don't re-render on connect/disconnect/reconnect.
  const gateway = useStoreSelector($gateway, g => (mode === 'mcp' ? g : null))

  const [query, setQuery] = useState('')

  const {
    data: skills,
    isError: skillsFailed,
    error: skillsError
  } = useQuery({
    queryKey: SKILLS_QUERY_KEY,
    queryFn: getSkills,
    staleTime: 60_000
  })

  const {
    data: toolsets,
    isError: toolsetsFailed,
    error: toolsetsError
  } = useQuery({
    queryKey: TOOLSETS_QUERY_KEY,
    queryFn: getToolsets,
    staleTime: 60_000
  })

  // tool name -> call count over the analytics window. null = still loading
  // (badges show skeletons); {} = loaded empty / unavailable backend.
  const [toolCalls, setToolCalls] = useState<Record<string, number> | null>(null)
  // Bumped on profile switch so a slow analytics load from profile A can't set
  // toolCalls after the user moved to B.
  const toolCallsEpoch = useRef(0)
  const skillsSortDesc = useStore($skillsSortDesc)
  const toolsetsSortDesc = useStore($toolsetsSortDesc)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null)
  const [selectedToolset, setSelectedToolset] = useState<string | null>(null)

  const refreshCapabilities = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: SKILLS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: TOOLSETS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ['skill-doc'] })
    ])

    invalidateSlashCompletions()

    // An explicit refresh is the one time we bypass the analytics TTL — but
    // only if the badges are already on screen; otherwise let the lazy load
    // pick it up when Toolsets is first shown. Guard the async set against a
    // profile switch landing before it resolves.
    if (toolCallsCache.size > 0) {
      const epoch = toolCallsEpoch.current

      loadToolCalls(true)
        .then(value => toolCallsEpoch.current === epoch && setToolCalls(value))
        .catch(() => toolCallsEpoch.current === epoch && setToolCalls({}))
    }
  }, [])

  const refreshToolsets = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: TOOLSETS_QUERY_KEY })
  }, [])

  useRefreshHotkey(refreshCapabilities)

  // Per-tool call counts feed ONLY the Toolsets tab's usage badges/sort, and
  // the query behind them is a 365-day message scan — heavy. Fetch it lazily
  // the first time Toolsets is shown, never on Skills or MCP, so it can't
  // starve the MCP tab's config load. Absent → toolsets sort A–Z until it lands.
  useEffect(() => {
    if (mode !== 'toolsets' || toolCalls !== null) {
      return
    }

    let cancelled = false
    // Guard the setter by epoch too: when toolCalls is already null at switch
    // time, setToolCalls(null) is a no-op so this effect never re-runs to flip
    // `cancelled` — the epoch check catches that gap.
    const epoch = toolCallsEpoch.current
    const live = () => !cancelled && toolCallsEpoch.current === epoch

    loadToolCalls()
      .then(value => live() && setToolCalls(value))
      .catch(() => live() && setToolCalls({}))

    return () => void (cancelled = true)
  }, [mode, toolCalls])

  // On a profile switch the analytics cache is profile-keyed, but our local
  // toolCalls state isn't — leaving it non-null would keep the lazy effect from
  // ever re-running, so badges/sort would show the previous profile's counts.
  // Reset to null so the next Toolsets view reloads for the active profile.
  useOnProfileSwitch(() => {
    toolCallsEpoch.current += 1
    setToolCalls(null)
  })

  const visibleSkills = useMemo(
    () => (skills ? filteredSkills(skills, query, skillsSortDesc, t.skills.categories) : []),
    [query, skills, skillsSortDesc, t.skills.categories]
  )

  const visibleToolsets = useMemo(
    () => (toolsets ? filteredToolsets(toolsets, query, toolCalls ?? {}, toolsetsSortDesc, locale) : []),
    [locale, query, toolCalls, toolsets, toolsetsSortDesc]
  )

  // Bulk actions ("All" master switch, "Disable unused") and the master-switch
  // state target the WHOLE tab, never the search-filtered view — a tab-wide
  // control that silently scoped to the current query would be a lie.
  const bulkSkills = skills ?? []
  const bulkToolsets = useMemo(() => (toolsets ?? []).filter(ts => isDesktopToolsetVisible(ts.name)), [toolsets])

  // Rotating placeholder nudges from the user's own data — teach that search
  // understands categories and tool names, not just titles.
  const searchHints = useMemo(() => {
    if (mode === 'skills' && skills?.length) {
      const counts = new Map<string, number>()

      for (const skill of skills) {
        const key = categoryFor(skill)
        counts.set(key, (counts.get(key) || 0) + 1)
      }

      return [...counts.entries()]
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5)
        .map(([category]) => t.common.tryHint(categoryLabel(category, t.skills.categories)))
    }

    if (mode === 'toolsets' && toolsets?.length) {
      return toolsets
        .filter(ts => isDesktopToolsetVisible(ts.name) && toolNames(ts).length > 0)
        .slice(0, 5)
        .map(ts => t.common.tryHint(toolNames(ts)[0]))
    }

    return undefined
  }, [mode, skills, toolsets, t])

  // Keep a valid selection: fall back to the first visible row when the
  // current selection is filtered out (or nothing is selected yet).
  const activeSkill = useMemo(
    () => visibleSkills.find(s => s.name === selectedSkill) ?? visibleSkills[0] ?? null,
    [selectedSkill, visibleSkills]
  )

  const activeToolset = useMemo(
    () => visibleToolsets.find(ts => ts.name === selectedToolset) ?? visibleToolsets[0] ?? null,
    [selectedToolset, visibleToolsets]
  )

  // Single toggles are optimistic and silent on success (the row repaints
  // immediately — a toast per flip would spam rapid customization). Errors
  // revert and notify. Stable callbacks keep React.memo(CapRow) effective.
  const handleSelectSkill = useCallback((name: string) => setSelectedSkill(name), [])
  const handleSelectToolset = useCallback((name: string) => setSelectedToolset(name), [])

  const handleToggleSkill = useCallback(
    async (skillName: string, enabled: boolean) => {
      setSkills(current => current?.map(row => (row.name === skillName ? { ...row, enabled } : row)) ?? current)

      try {
        await setSkillEnabled(skillName, enabled)
        // A disabled skill loses its `/name` command, so the composer's cached
        // `/` list has to be dropped along with the row repaint.
        invalidateSlashCompletions()
      } catch (err) {
        setSkills(
          current => current?.map(row => (row.name === skillName ? { ...row, enabled: !enabled } : row)) ?? current
        )
        notifyError(err, t.skills.failedToUpdate(skillName))
      }
    },
    [t.skills]
  )

  const handleToggleToolset = useCallback(
    async (toolsetName: string, enabled: boolean) => {
      setToolsets(
        current =>
          current?.map(row => (row.name === toolsetName ? { ...row, enabled, available: enabled } : row)) ?? current
      )

      try {
        await setToolsetEnabled(toolsetName, enabled)
      } catch (err) {
        setToolsets(
          current =>
            current?.map(row => (row.name === toolsetName ? { ...row, enabled: !enabled, available: !enabled } : row)) ??
            current
        )
        const target = queryClient.getQueryData<ToolsetInfo[]>(TOOLSETS_QUERY_KEY)?.find(ts => ts.name === toolsetName)
        notifyError(err, t.skills.failedToUpdate(target ? localizedToolsetCopy(target, locale).label : toolsetName))
      }
    },
    [locale, t.skills]
  )

  // Sequential on purpose: each toggle is a config read-modify-write on the
  // backend; parallel calls would race the disabled-list save.
  async function bulkApply(skillTargets: SkillInfo[], toolsetTargets: ToolsetInfo[], enabled: boolean) {
    if (bulkBusy || skillTargets.length + toolsetTargets.length === 0) {
      return
    }

    setBulkBusy(true)

    let done = 0

    try {
      for (const row of skillTargets) {
        await setSkillEnabled(row.name, enabled)
        setSkills(cur => cur?.map(r => (r.name === row.name ? { ...r, enabled } : r)) ?? cur)
        done += 1
      }

      for (const row of toolsetTargets) {
        await setToolsetEnabled(row.name, enabled)
        setToolsets(cur => cur?.map(r => (r.name === row.name ? { ...r, enabled, available: enabled } : r)) ?? cur)
        done += 1
      }

      notify({ kind: 'success', title: t.skills.bulkUpdated(done), message: '' })
    } catch (err) {
      notifyError(err, t.skills.failedToUpdate(mode === 'skills' ? t.skills.tabSkills : t.skills.tabToolsets))
    } finally {
      invalidateSlashCompletions()
      setBulkBusy(false)
    }
  }

  const bulkToggle = (enabled: boolean) =>
    mode === 'skills'
      ? bulkApply(
          bulkSkills.filter(row => row.enabled !== enabled),
          [],
          enabled
        )
      : bulkApply(
          [],
          bulkToolsets.filter(row => row.enabled !== enabled),
          enabled
        )

  // "Never used" = zero recorded activity. The pruning move for a 100+ skill
  // install: keep the workhorses, shed the noise.
  const disableUnused = () =>
    bulkApply(
      bulkSkills.filter(skill => skill.enabled && usageOf(skill) === 0),
      [],
      false
    )

  // One switch line covering enable-all/disable-all.
  const bulkSwitch = (allEnabled: boolean): ListStripMenuToggle => ({
    checked: allEnabled,
    disabled: bulkBusy,
    label: t.skills.all,
    onToggle: checked => void bulkToggle(checked)
  })

  const allSkillsEnabled = bulkSkills.length > 0 && bulkSkills.every(s => s.enabled)
  const allToolsetsEnabled = bulkToolsets.length > 0 && bulkToolsets.every(ts => ts.enabled)

  const sortButton = (desc: boolean, flip: () => void) => (
    <ListStripButton onClick={flip}>{desc ? t.skills.sortMostUsedDesc : t.skills.sortLeastUsedAsc}</ListStripButton>
  )

  // Full-bleed empty state, matching the MCP tab (spans both columns, not a
  // cramped note in the left rail). Query-aware, and says "tools" not the
  // internal "toolsets".
  const capabilityEmpty = (noun: string) => {
    const q = query.trim()

    return (
      <div className="flex h-full min-h-0 flex-1">
        <PanelEmpty
          description={q ? t.skills.emptyNothingMatches(q) : t.skills.emptyNoneAvailable(noun)}
          icon="search"
          title={t.skills.emptyNoneFound(noun)}
        />
      </div>
    )
  }

  // Learned/local skills are editable + archivable, mirroring the memory
  // graph (same /api/learning/node endpoints — delete archives, restorable
  // via `hermes curator restore`).
  const [skillEditor, setSkillEditor] = useState<null | { content: string; name: string }>(null)
  const [skillDraft, setSkillDraft] = useState('')
  const [skillSaving, setSkillSaving] = useState(false)
  const [archiveTarget, setArchiveTarget] = useState<null | string>(null)
  // Bumped on profile switch so an in-flight openSkillEditor fetch from profile
  // A can't reopen the editor with A's content after switching to B.
  const skillEditorEpoch = useRef(0)

  // A profile switch swaps the backend under the open editor/archive dialog —
  // their targets belong to profile A, so a save/archive would hit B. Drop them
  // so nothing edits or archives against the newly active profile.
  useOnProfileSwitch(() => {
    skillEditorEpoch.current += 1
    setSkillEditor(null)
    setSkillDraft('')
    setArchiveTarget(null)
  })

  const openSkillEditor = async (name: string) => {
    const epoch = skillEditorEpoch.current

    try {
      const node = await getLearningNode(name)

      if (skillEditorEpoch.current !== epoch) {
        return
      }

      setSkillEditor({ content: node.content, name })
      setSkillDraft(node.content)
    } catch (err) {
      notifyError(err, name)
    }
  }

  const saveSkillEdit = async () => {
    if (!skillEditor) {
      return
    }

    setSkillSaving(true)

    try {
      await editLearningNode(skillEditor.name, skillDraft)
      notify({
        kind: 'success',
        title: t.skills.skillUpdated,
        message: t.skills.appliesToNewSessions(skillEditor.name)
      })
      const editedName = skillEditor.name
      setSkillEditor(null)
      void queryClient.invalidateQueries({ queryKey: ['skill-doc', editedName] })
      void refreshCapabilities()
    } catch (err) {
      notifyError(err, skillEditor.name)
    } finally {
      setSkillSaving(false)
    }
  }

  const skillEditorPane = skillEditor && (
    <DetailPane
      actions={
        <Button disabled={skillSaving} onClick={() => void saveSkillEdit()} size="xs">
          {skillSaving ? t.common.saving : t.common.save}
        </Button>
      }
      id="skill-editor"
      onClose={() => setSkillEditor(null)}
      title={<span className="text-[0.68rem] font-normal text-muted-foreground/60">{skillEditor.name}/SKILL.md</span>}
    >
      <Suspense fallback={<PageLoader className="min-h-32" />}>
        <LazyCodeEditor
          filePath="SKILL.md"
          initialValue={skillEditor.content}
          key={skillEditor.name}
          onCancel={() => setSkillEditor(null)}
          onChange={setSkillDraft}
          onSave={() => void saveSkillEdit()}
        />
      </Suspense>
    </DetailPane>
  )

  return (
    <PageSearchShell
      {...props}
      activeTab={mode}
      onSearchChange={setQuery}
      onTabChange={id => setMode(id as (typeof SKILLS_MODES)[number])}
      // MCP manages a handful of entries with the editor right there —
      // searching it is noise.
      searchHidden={mode === 'mcp'}
      searchHints={searchHints}
      searchPlaceholder={
        mode === 'skills'
          ? t.skills.searchSkills
          : mode === 'hub'
            ? t.skills.hub.searchPlaceholder
            : t.skills.searchToolsets
      }
      searchValue={query}
      tabs={[
        { id: 'skills', label: t.skills.tabSkills, meta: skills?.length ?? null },
        { id: 'toolsets', label: t.skills.tabToolsets, meta: toolsets ? visibleToolsetCount(toolsets) : null },
        { id: 'mcp', label: t.skills.tabMcp },
        { id: 'hub', label: t.skills.tabHub }
      ]}
    >
      {mode === 'hub' ? (
        <Suspense fallback={<PageLoader label={t.skills.loading} />}>
          <LazySkillsHub query={query} />
        </Suspense>
      ) : mode === 'mcp' ? (
        <Suspense fallback={<PageLoader label={t.skills.loading} />}>
          <LazyMcpTab gateway={gateway} />
        </Suspense>
      ) : mode === 'skills' ? (
        skillsFailed && !skills ? (
          <div className="flex h-full min-h-0 flex-1">
            <PanelEmpty
              action={
                <Button onClick={() => void refreshCapabilities()} size="sm">
                  {t.skills.refresh}
                </Button>
              }
              description={skillsError?.message}
              icon="error"
              title={t.skills.skillsLoadFailed}
            />
          </div>
        ) : !skills ? (
          <PageLoader label={t.skills.loading} />
        ) : visibleSkills.length === 0 ? (
          capabilityEmpty(t.skills.tabSkills)
        ) : (
          <MasterDetail pane={skillEditorPane} split="wide">
            <VirtualizedSkillsList
              activeSkillName={activeSkill?.name ?? null}
              bulkBusy={bulkBusy}
              categories={t.skills.categories}
              header={
                <ListStrip
                  left={sortButton(skillsSortDesc, () => $skillsSortDesc.set(!$skillsSortDesc.get()))}
                  right={
                    <ListStripMenu
                      items={[
                        { disabled: bulkBusy, label: t.skills.disableUnused, onSelect: () => void disableUnused() }
                      ]}
                      label={t.skills.tabSkills}
                      toggle={bulkSwitch(allSkillsEnabled)}
                    />
                  }
                />
              }
              onSelect={handleSelectSkill}
              onToggle={handleToggleSkill}
              provenanceLabels={t.skills.provenance}
              skills={visibleSkills}
            />
            <DetailColumn footer={t.skills.changesApplyNewSessions} revealKey={activeSkill?.name}>
              {activeSkill && (
                <SkillDetail
                  busy={bulkBusy}
                  onArchive={() => setArchiveTarget(activeSkill.name)}
                  onEdit={() => void openSkillEditor(activeSkill.name)}
                  onToggle={enabled => void handleToggleSkill(activeSkill.name, enabled)}
                  skill={activeSkill}
                />
              )}
            </DetailColumn>
          </MasterDetail>
        )
      ) : toolsetsFailed && !toolsets ? (
        <div className="flex h-full min-h-0 flex-1">
          <PanelEmpty
            action={
              <Button onClick={() => void refreshCapabilities()} size="sm">
                {t.skills.refresh}
              </Button>
            }
            description={toolsetsError?.message}
            icon="error"
            title={t.skills.skillsLoadFailed}
          />
        </div>
      ) : !toolsets ? (
        <PageLoader label={t.skills.loading} />
      ) : visibleToolsets.length === 0 ? (
        capabilityEmpty(t.skills.tabToolsets)
      ) : (
        <MasterDetail split="wide">
          <ListColumn
            header={
              <ListStrip
                left={sortButton(toolsetsSortDesc, () => $toolsetsSortDesc.set(!$toolsetsSortDesc.get()))}
                right={<ListStripMenu label={t.skills.tabToolsets} toggle={bulkSwitch(allToolsetsEnabled)} />}
              />
            }
          >
            {visibleToolsets.map(toolset => {
              const { description, label } = localizedToolsetCopy(toolset, locale)
              const calls = toolCalls ? toolsetCalls(toolset, toolCalls) : null

              return (
                <CapRow
                  active={activeToolset?.name === toolset.name}
                  busy={bulkBusy}
                  enabled={toolset.enabled}
                  itemId={toolset.name}
                  key={toolset.name}
                  meta={
                    calls === null ? (
                      <CountSkeleton />
                    ) : calls > 0 ? (
                      `×${compactNumber(calls)}`
                    ) : (
                      t.skills.detailExtras.toolsCount(toolNames(toolset).length)
                    )
                  }
                  onSelect={handleSelectToolset}
                  onToggle={handleToggleToolset}
                  subtitle={description}
                  title={label}
                  toggleLabel={t.skills.toggleToolset(label, !toolset.enabled)}
                />
              )
            })}
          </ListColumn>
          <DetailColumn footer={t.skills.changesApplyNewSessions} revealKey={activeToolset?.name}>
            {activeToolset && (
              <ToolsetDetail onConfiguredChange={refreshToolsets} toolCalls={toolCalls ?? {}} toolset={activeToolset} />
            )}
          </DetailColumn>
        </MasterDetail>
      )}
      {archiveTarget && (
        <ArchiveSkillConfirmDialog
          onApply={() => {
            const name = archiveTarget
            const snapshot = skills

            setSkills(current => current?.filter(skill => skill.name !== name) ?? current)
            invalidateSlashCompletions()

            if (skillEditor?.name === name) {
              setSkillEditor(null)
            }

            return () => setSkills(snapshot)
          }}
          onClose={() => setArchiveTarget(null)}
          onFailure={(err, name) => notifyError(err, name)}
          open
          skillId={archiveTarget}
          skillName={archiveTarget}
        />
      )}
    </PageSearchShell>
  )
}

function VirtualizedSkillsList({
  activeSkillName,
  bulkBusy,
  categories,
  header,
  onSelect,
  onToggle,
  provenanceLabels,
  skills
}: {
  activeSkillName: null | string
  bulkBusy: boolean
  categories: Record<string, string>
  header: React.ReactNode
  onSelect: (name: string) => void
  onToggle: (name: string, enabled: boolean) => void
  provenanceLabels: { agent: string; bundled: string; hub: string }
  skills: SkillInfo[]
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const virtualizer = useVirtualizer({
    count: skills.length,
    estimateSize: () => 56,
    getScrollElement: () => scrollRef.current,
    initialRect: { height: 600, width: 320 },
    overscan: 8
  })

  return (
    <ListColumn header={header} scrollRef={scrollRef}>
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(virtualRow => {
          const skill = skills[virtualRow.index]

          if (!skill) {
            return null
          }

          const provenance = skill.provenance

          const badgeLabel =
            provenance === 'agent'
              ? provenanceLabels.agent
              : provenance === 'hub'
                ? provenanceLabels.hub
                : undefined

          const badgeVariant = provenance === 'agent' ? 'default' : 'muted'

          return (
            <div
              className="absolute inset-x-0 top-0 pb-0.5"
              data-index={virtualRow.index}
              key={skill.name}
              ref={virtualizer.measureElement}
              style={{ transform: `translateY(${virtualRow.start}px)` }}
            >
              <CapRow
                active={activeSkillName === skill.name}
                badgeLabel={badgeLabel}
                badgeVariant={badgeVariant}
                busy={bulkBusy}
                enabled={skill.enabled}
                itemId={skill.name}
                meta={usageOf(skill) > 0 ? `×${compactNumber(usageOf(skill))}` : undefined}
                onSelect={onSelect}
                onToggle={onToggle}
                subtitle={categoryLabel(categoryFor(skill), categories)}
                title={skill.name}
                toggleLabel={skill.name}
              />
            </div>
          )
        })}
      </div>
    </ListColumn>
  )
}

// Shared inspector header — mirrors Messaging's PlatformDetail so Skills and
// Tools share one title/description block and tab switches don't jump.
function DetailHeader({
  description,
  pills,
  title
}: {
  description: React.ReactNode
  pills?: React.ReactNode
  title: string
}) {
  return (
    <header>
      <div className="flex min-h-6 flex-wrap items-center gap-2">
        <h3 className="min-w-0 truncate text-[0.9375rem] font-semibold tracking-tight">{title}</h3>
        {pills}
      </div>
      <p className="mt-1 text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
        {description}
      </p>
    </header>
  )
}

const LazyCompactMarkdown = lazy(() =>
  import('@/components/chat/compact-markdown').then(module => ({ default: module.CompactMarkdown }))
)

interface ParsedSkillDoc {
  body: string
  tags: string[]
  version?: string
}

function parseYamlListField(frontmatter: string, field: string): string[] {
  const inline = frontmatter.match(new RegExp(`^${field}:\\s*\\[([^\\]]+)\\]`, 'm'))

  if (inline) {
    return inline[1]
      .split(',')
      .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }

  const block = frontmatter.match(new RegExp(`^${field}:\\s*\\n((?:[ \\t]+-[^\\n]+\\n?)+)`, 'm'))

  if (block) {
    return block[1]
      .split(/\r?\n/)
      .map(line => line.replace(/^\s*-\s*/, '').trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }

  const scalar = frontmatter.match(new RegExp(`^${field}:\\s*(.+)$`, 'm'))

  if (scalar) {
    const val = scalar[1].trim().replace(/^['"]|['"]$/g, '')

    return val ? [val] : []
  }

  return []
}

function parseSkillMarkdown(raw: string): ParsedSkillDoc {
  const trimmed = raw.trim()
  const fmMatch = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)

  if (!fmMatch) {
    return { body: trimmed, tags: [] }
  }

  const fm = fmMatch[1]
  const body = fmMatch[2].trim()
  const versionMatch = fm.match(/^version:\s*(.+)$/m)

  return {
    body,
    tags: parseYamlListField(fm, 'tags').slice(0, 8),
    version: versionMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '') || undefined
  }
}

const SKILL_DOC_PREVIEW_LIMIT = 10_000
const SKILL_DOC_PREVIEW_TARGET = 8_000

function sliceSkillMarkdownPreview(body: string): string {
  if (body.length <= SKILL_DOC_PREVIEW_LIMIT) {
    return body
  }

  let cut = -1
  const minCut = Math.max(2_000, SKILL_DOC_PREVIEW_TARGET - 1_500)
  const headingIdx = body.lastIndexOf('\n#', SKILL_DOC_PREVIEW_TARGET)

  if (headingIdx >= minCut) {
    cut = headingIdx
  }

  if (cut < 0) {
    const paraIdx = body.lastIndexOf('\n\n', SKILL_DOC_PREVIEW_TARGET)

    if (paraIdx >= minCut) {
      cut = paraIdx
    }
  }

  if (cut < 0) {
    const nextPara = body.indexOf('\n\n', SKILL_DOC_PREVIEW_TARGET)

    if (nextPara > 0 && nextPara <= SKILL_DOC_PREVIEW_TARGET + 1_200) {
      cut = nextPara
    }
  }

  if (cut < 0) {
    const lineIdx = body.lastIndexOf('\n', SKILL_DOC_PREVIEW_TARGET)
    cut = lineIdx >= minCut ? lineIdx : SKILL_DOC_PREVIEW_TARGET
  }

  let preview = body.slice(0, cut).trimEnd()
  const fenceMatches = preview.match(/^\s*```/gm)

  // Avoid slicing inside an open fenced code block — close it cleanly.
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    preview = `${preview}\n\`\`\``
  }

  return preview
}

function formatDocumentSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length
  const kb = Math.max(1, Math.round(bytes / 1024))

  return `${kb} KB`
}

function SkillDetail({
  busy,
  onArchive,
  onEdit,
  onToggle,
  skill
}: {
  busy: boolean
  onArchive: () => void
  onEdit: () => void
  onToggle: (enabled: boolean) => void
  skill: SkillInfo
}) {
  const { t } = useI18n()
  const extras = t.skills.detailExtras
  // Only learned/local skills are the user's to rewrite or archive — bundled
  // and hub skills are managed by their sources.
  const editable = skill.provenance === 'agent'
  const usage = usageOf(skill)
  const [copiedSkill, setCopiedSkill] = useState<string | null>(null)
  const [expandedDocSkill, setExpandedDocSkill] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const copiedPath = copiedSkill === skill.name
  const docExpanded = expandedDocSkill === skill.name

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    },
    []
  )

  const docQuery = useQuery({
    queryKey: ['skill-doc', skill.name],
    queryFn: async () => {
      try {
        const res = await getSkillContent(skill.name)

        if (res?.content) {
          return res
        }
      } catch {
        // Fallback to learning node endpoint for older gateways.
      }

      const node = await getLearningNode(skill.name)

      return { content: node?.content ?? '', name: skill.name, path: undefined }
    },
    staleTime: 60_000,
    retry: false
  })

  const parsed = useMemo(() => parseSkillMarkdown(docQuery.data?.content ?? ''), [docQuery.data?.content])
  const isLargeDoc = parsed.body.length > SKILL_DOC_PREVIEW_LIMIT

  const previewBody = useMemo(
    () => (isLargeDoc ? sliceSkillMarkdownPreview(parsed.body) : parsed.body),
    [isLargeDoc, parsed.body]
  )

  const docSizeLabel = useMemo(() => (isLargeDoc ? formatDocumentSize(parsed.body) : ''), [isLargeDoc, parsed.body])
  const markdownToRender = useDeferredValue(isLargeDoc && !docExpanded ? previewBody : parsed.body)
  const displayPath = docQuery.data?.path ? normalizeDisplayPath(docQuery.data.path) : ''

  const copyPath = () => {
    const rawPath = docQuery.data?.path

    if (!rawPath) {
      return
    }

    void navigator.clipboard
      .writeText(rawPath)
      .then(() => {
        setCopiedSkill(skill.name)

        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }

        copyTimerRef.current = window.setTimeout(() => {
          setCopiedSkill(null)
          copyTimerRef.current = null
        }, 1600)
      })
      .catch(() => {})
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <DetailHeader
            description={asText(skill.description) || t.skills.noDescription}
            pills={
              <>
                <PanelPill>{categoryLabel(categoryFor(skill), t.skills.categories)}</PanelPill>
                {skill.provenance && skill.provenance !== 'bundled' && (
                  <PanelPill tone={skill.provenance === 'agent' ? 'good' : 'muted'}>
                    {t.skills.provenance[skill.provenance]}
                  </PanelPill>
                )}
                {parsed.version && <PanelPill tone="muted">v{parsed.version}</PanelPill>}
                {usage > 0 && <PanelPill tone="muted">{extras.usedTimes(compactNumber(usage))}</PanelPill>}
              </>
            }
            title={skill.name}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {editable && (
            <>
              <Button className="h-7 gap-1.5 rounded-lg px-2.5 text-xs" onClick={onEdit} size="xs" variant="outline">
                <Codicon name="edit" size="0.75rem" />
                {t.skills.edit}
              </Button>
              <Button
                className="h-7 gap-1.5 rounded-lg border border-destructive/25 bg-destructive/5 px-2.5 text-xs text-destructive hover:bg-destructive/12 hover:text-destructive"
                onClick={onArchive}
                size="xs"
                variant="ghost"
              >
                <Codicon name="archive" size="0.75rem" />
                {t.skills.archive}
              </Button>
            </>
          )}
          <div className="flex h-7 items-center gap-2 rounded-lg border border-(--ui-stroke-tertiary)/70 bg-(--ui-bg-tertiary)/40 px-2.5">
            <span className="text-xs font-medium text-(--ui-text-secondary)">
              {skill.enabled ? extras.enabled : extras.disabled}
            </span>
            <Switch
              aria-label={skill.name}
              checked={skill.enabled}
              disabled={busy}
              onCheckedChange={onToggle}
              size="xs"
            />
          </div>
        </div>
      </div>

      {(displayPath || parsed.tags.length > 0) && (
        <div className="space-y-2 border-y border-(--ui-stroke-tertiary)/55 py-2.5">
          {displayPath && (
            <Tip label={extras.clickToCopyPath}>
              <button
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-(--ui-stroke-tertiary)/65 bg-(--ui-bg-tertiary)/35 px-3 py-1.5 font-mono text-[0.72rem] text-(--ui-text-secondary) transition-colors hover:border-(--ui-stroke-secondary) hover:text-foreground"
                onClick={copyPath}
                type="button"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Codicon className="shrink-0 opacity-75" name="file-code" size="0.78rem" />
                  <span className="truncate">{displayPath}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1 font-sans text-[0.6875rem] text-(--ui-text-tertiary)">
                  <Codicon name={copiedPath ? 'check' : 'copy'} size="0.72rem" />
                  <span>{copiedPath ? extras.copied : extras.copyPath}</span>
                </span>
              </button>
            </Tip>
          )}
          {parsed.tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {parsed.tags.map(tag => (
                <span
                  className="rounded-full border border-(--ui-stroke-tertiary)/70 bg-(--ui-bg-secondary)/50 px-2 py-0.5 text-[0.6875rem] text-(--ui-text-secondary)"
                  key={tag}
                >
                  #{tag}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="rounded-xl border border-(--ui-stroke-secondary)/75 bg-(--ui-bg-elevated)/65 p-5">
        <div className="mb-3 flex items-center justify-between border-b border-(--ui-stroke-tertiary)/50 pb-2">
          <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground/90">
            <Codicon className="opacity-75" name="book" size="0.8125rem" />
            {extras.instructionsHeading}
          </span>
        </div>
        {docQuery.isLoading ? (
          <div className="space-y-2.5 py-2">
            <div className="h-3.5 w-2/5 animate-pulse rounded bg-(--ui-bg-tertiary)/85" />
            <div className="h-3 w-full animate-pulse rounded bg-(--ui-bg-tertiary)/70" />
            <div className="h-3 w-5/6 animate-pulse rounded bg-(--ui-bg-tertiary)/70" />
            <div className="h-3 w-3/4 animate-pulse rounded bg-(--ui-bg-tertiary)/60" />
          </div>
        ) : parsed.body ? (
          <Suspense
            fallback={
              <div className="space-y-2.5 py-2">
                <div className="h-3 w-full animate-pulse rounded bg-(--ui-bg-tertiary)/70" />
                <div className="h-3 w-5/6 animate-pulse rounded bg-(--ui-bg-tertiary)/60" />
              </div>
            }
          >
            <LazyCompactMarkdown className="text-[0.8125rem] leading-[1.68]" text={markdownToRender} />
            {isLargeDoc && (
              <div className="mt-4 flex justify-center border-t border-(--ui-stroke-tertiary)/50 pt-3">
                <Button
                  onClick={() => setExpandedDocSkill(docExpanded ? null : skill.name)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {docExpanded ? t.skills.collapseDocument : t.skills.showFullDocument(docSizeLabel)}
                </Button>
              </div>
            )}
          </Suspense>
        ) : (
          <p className="py-2 text-xs text-(--ui-text-tertiary)">{extras.noInstructions}</p>
        )}
      </div>
    </div>
  )
}

function ToolsetDetail({
  toolset,
  toolCalls,
  onConfiguredChange
}: {
  toolset: ToolsetInfo
  toolCalls: Record<string, number>
  onConfiguredChange: () => void
}) {
  const { locale, t } = useI18n()
  const navigate = useNavigate()
  const tools = toolNames(toolset)
  const { description, label } = localizedToolsetCopy(toolset, locale)

  return (
    <>
      {/* "Configured" as a resting state is noise — only the warn state earns a pill. */}
      <DetailHeader
        description={description || t.skills.noDescription}
        pills={!toolset.configured && <PanelPill tone="warn">{t.skills.needsKeys}</PanelPill>}
        title={label}
      />
      {tools.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {tools.map(name => (
            <ToolChip key={name}>
              {name}
              {(toolCalls[name] ?? 0) > 0 && (
                <span className="ml-1 text-(--ui-text-quaternary)">×{compactNumber(toolCalls[name])}</span>
              )}
            </ToolChip>
          ))}
        </div>
      )}
      {toolset.name === 'vision' && (
        // Vision has no provider matrix — model resolution runs through the
        // auxiliary model config. Point at the actual home (Settings → Models,
        // aux "vision" row) via an internal deep link instead of leaving the
        // detail pane empty.
        <div className="grid gap-1.5">
          <p className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
            {t.skills.visionModelHint}
          </p>
          <div>
            <Button
              onClick={() => navigate(`${SETTINGS_ROUTE}?tab=config:model&aux=vision`)}
              size="xs"
              variant="textStrong"
            >
              {t.skills.visionModelLink}
            </Button>
          </div>
        </div>
      )}
      {toolset.name === 'computer_use' && (
        <Suspense fallback={<PageLoader className="min-h-16" />}>
          <LazyComputerUsePanel onConfiguredChange={onConfiguredChange} />
        </Suspense>
      )}
      {toolset.name === 'terminal' && (
        <Suspense fallback={<PageLoader className="min-h-16" />}>
          <LazyTerminalBackendPanel onConfiguredChange={onConfiguredChange} />
        </Suspense>
      )}
      <Suspense fallback={<PageLoader className="min-h-16" />}>
        <LazyToolsetConfigPanel key={toolset.name} onConfiguredChange={onConfiguredChange} toolset={toolset.name} />
      </Suspense>
    </>
  )
}
