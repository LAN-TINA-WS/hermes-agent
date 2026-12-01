import type { useSensors } from '@dnd-kit/core'
import type * as React from 'react'
import { memo, useCallback, useEffect, useMemo, useRef } from 'react'

import { SidebarPanelLabel } from '@/app/shell/sidebar-label'
import { CollapsibleMotion } from '@/components/ui/collapsible-motion'
import { DisclosureCaret } from '@/components/ui/disclosure-caret'
import { SidebarGroup, SidebarGroupContent } from '@/components/ui/sidebar'
import type { HermesGitWorktree } from '@/global'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { flattenSessionsWithBranches } from '@/lib/session-branch-tree'
import { groupEntriesByRecency, type SidebarListRow, toSessionRows } from '@/lib/session-date-groups'
import { sessionBucketLabel } from '@/lib/time'
import { cn } from '@/lib/utils'
import { sessionPinId } from '@/store/session'

import { SidebarDateDivider, SidebarSectionMeta } from './chrome'
import {
  EnteredProjectContent,
  ProjectOverviewRow,
  type SidebarProjectTree,
  type SidebarSessionGroup,
  SidebarWorkspaceGroup,
  type SidebarWorkspaceTree
} from './projects'
import { ReorderableList, useSortableBindings } from './reorderable-list'
import { SidebarSessionSkeletons } from './section-states'
import { RenameSessionDialogHost } from './session-actions-menu'
import { SidebarSessionRow } from './session-row'
import { VirtualSessionList } from './virtual-session-list'

export const VIRTUALIZE_THRESHOLD = 25

interface SidebarSectionHeaderProps {
  label: string
  open: boolean
  onToggle: () => void
  action?: React.ReactNode
  meta?: React.ReactNode
  icon?: React.ReactNode
  // When false the section can't be collapsed: the label renders static (no
  // toggle, no caret) and the section is always open. Used for the single-
  // project view, where collapsing one project makes no sense.
  collapsible?: boolean
}

function SidebarSectionHeader({
  label,
  open,
  onToggle,
  action,
  meta,
  icon,
  collapsible = true
}: SidebarSectionHeaderProps) {
  const labelBody = (
    <>
      {icon}
      <SidebarPanelLabel className={icon ? 'pl-0.5' : undefined} dotClassName={icon ? 'hidden' : undefined}>
        {label}
      </SidebarPanelLabel>
      {meta && <SidebarSectionMeta>{meta}</SidebarSectionMeta>}
    </>
  )

  return (
    <div className="group/section flex shrink-0 items-center justify-between gap-1 pb-1 pt-1.5">
      {collapsible ? (
        <button
          aria-expanded={open}
          // min-w-0 lets the label truncate at narrow sidebar widths instead of
          // pushing the header's trailing action icons out of view.
          className="group/section-label flex min-w-0 flex-1 cursor-pointer items-center gap-1 bg-transparent text-left leading-none"
          onClick={onToggle}
          type="button"
        >
          {labelBody}
          <DisclosureCaret
            className={cn(
              'text-(--ui-text-tertiary) transition',
              !open ? 'opacity-65 group-hover/section-label:opacity-100' : 'opacity-0 group-hover/section-label:opacity-100'
            )}
            open={open}
          />
        </button>
      ) : (
        <div className="flex w-fit min-w-0 items-center gap-1 leading-none">{labelBody}</div>
      )}
      {action}
    </div>
  )
}

interface SidebarSessionsSectionProps {
  label: string
  open: boolean
  onToggle: () => void
  sessions: SessionInfo[]
  activeSessionId: null | string
  workingSessionIdSet: Set<string>
  onResumeSession: (sessionId: string) => void
  onDeleteSession: (sessionId: string) => void
  onArchiveSession: (sessionId: string) => void
  onBranchSession?: (sessionId: string, profile?: string) => void
  onTogglePin: (sessionId: string) => void
  onNewSessionInWorkspace?: (path: null | string) => void
  pinned: boolean
  isSessionPinned?: (session: SessionInfo) => boolean
  rootClassName?: string
  contentClassName?: string
  emptyState: React.ReactNode
  forceEmptyState?: boolean
  headerAction?: React.ReactNode
  footer?: React.ReactNode
  /** Leading sections (e.g. Pinned) that scroll INSIDE the virtualized sessions viewport above the list. */
  scrollHeader?: React.ReactNode
  /** Trailing sections that scroll INSIDE the sessions viewport (e.g. messaging channels). */
  scrollFooter?: React.ReactNode
  groups?: SidebarSessionGroup[]
  tree?: SidebarWorkspaceTree[]
  // Project overview: when present, render a drill-in list of project rows
  // instead of sessions. Clicking a row enters that project (onEnterProject),
  // which then passes `projectContent` on the next render. Takes precedence
  // over `tree` / `groups`.
  projectOverview?: SidebarProjectTree[]
  // Per-project preview rows (from the backend tree), keyed by project id.
  projectOverviewPreviews?: Record<string, SessionInfo[]>
  // True while the backend project tree is loading (overview skeleton).
  projectsLoading?: boolean
  onEnterProject?: (id: string) => void
  // The entered project's flattened content: main-checkout sessions render
  // directly (no redundant repo/branch header); only linked worktrees nest.
  projectContent?: SidebarProjectTree
  // Live git lanes (`git worktree list`) for repos in the entered project —
  // a VISUAL enhancer only (empty lanes), never session membership.
  projectRepoWorktrees?: Record<string, HermesGitWorktree[]>
  // Live session cache used for optimistic placement inside entered-project lanes.
  liveSessions?: SessionInfo[]
  // Client-side optimistic eviction layer (deleted/archived ids).
  removedSessionIds?: ReadonlySet<string>
  activeProjectId?: null | string
  labelMeta?: React.ReactNode
  labelIcon?: React.ReactNode
  // When false the section header is static (no caret/toggle) and always open.
  collapsible?: boolean
  sortable?: boolean
  // The flat session list is the only hand-reorderable surface (grouped/project
  // views sort deterministically), so it owns the one ReorderableList.
  onReorderSessions?: (ids: string[]) => void
  // Drag-to-reorder for the project overview list (top-level projects).
  onReorderProjects?: (ids: string[]) => void
  // Rendered atop the entered-project body (a "back to overview" row).
  projectBackRow?: React.ReactNode
  dndSensors?: ReturnType<typeof useSensors>
  // Tag every row with its owning profile. Set on the flat cross-profile
  // lists (Pinned / search results) in the All-profiles view, where no group
  // header communicates ownership (#66003).
  showProfileTags?: boolean
  // Insert "Yesterday" / "Last week" date dividers into the chronological
  // session list (flat recents + entered-project lanes). Off for hand-ordered
  // lists, pinned, messaging groups, and the project overview, where the order
  // isn't strictly by recency so a date bucket would be misleading.
  dateGrouped?: boolean
}

export function SidebarSessionsSection({
  label,
  open,
  onToggle,
  sessions,
  activeSessionId,
  workingSessionIdSet,
  onResumeSession,
  onDeleteSession,
  onArchiveSession,
  onBranchSession,
  onTogglePin,
  onNewSessionInWorkspace,
  pinned,
  isSessionPinned,
  rootClassName,
  contentClassName,
  emptyState,
  forceEmptyState = false,
  headerAction,
  footer,
  scrollHeader,
  scrollFooter,
  groups,
  projectOverview,
  projectOverviewPreviews,
  projectsLoading = false,
  onEnterProject,
  projectContent,
  projectRepoWorktrees,
  liveSessions,
  removedSessionIds,
  activeProjectId,
  labelMeta,
  labelIcon,
  collapsible = true,
  sortable = false,
  onReorderSessions,
  onReorderProjects,
  projectBackRow,
  dndSensors,
  showProfileTags = false,
  dateGrouped = false
}: SidebarSessionsSectionProps) {
  const { t } = useI18n()
  const dividerLabels = t.sidebar.dateDivider
  const sectionOpen = collapsible ? open : true
  const hasGroupedSessions = Boolean(groups?.some(group => group.sessions.length > 0))
  // A defined project list is itself content (even an empty project should
  // render as a drill-in row so the user can see it exists).
  const hasProjectOverview = Boolean(projectOverview?.length)

  // Lanes count as content even with no rows left in them: the backend only
  // emits a lane that has sessions, so a lane surviving with zero rows means
  // they were filtered out (pinned) — the branch is real and must still render.
  // A genuinely empty project has no lanes at all and keeps its empty state.
  const hasProjectContent = Boolean(
    projectContent && (projectContent.sessionCount > 0 || projectContent.repos.some(repo => repo.groups.length > 0))
  )

  const showEmptyState =
    forceEmptyState || (!hasGroupedSessions && !hasProjectOverview && !hasProjectContent && sessions.length === 0)

  // The flat recents/pinned list is the only place sessions reorder by hand;
  // grouped/tree views always sort by creation date and never drag.
  const sessionsDraggable = sortable && !!onReorderSessions
  // Pinned and manual-drag lists pass sessions already in the caller's order.
  // Default recents stay dateGrouped and still re-sort roots by group recency
  // so partition buckets stay truthful — but NEVER for pins, where a turn
  // finishing was floating background tasks over the user's fixed ranking.
  const preserveInputOrder = pinned || (sessionsDraggable && !dateGrouped)

  const displayEntries = useMemo(
    () => flattenSessionsWithBranches(sessions, { preserveOrder: preserveInputOrder }),
    [sessions, preserveInputOrder]
  )

  const renderRow = useCallback(
    (session: SessionInfo, draggable: boolean, branchStem?: string) => {
      const isSelected = session.id === activeSessionId
      const isWorking = workingSessionIdSet.has(session.id)
      const rowPinned = isSessionPinned ? isSessionPinned(session) : pinned

      if (draggable && !branchStem) {
        return (
          <SortableSidebarSessionRow
            isPinned={rowPinned}
            isSelected={isSelected}
            isWorking={isWorking}
            key={session.id}
            onArchiveSession={onArchiveSession}
            onBranchSession={onBranchSession}
            onDeleteSession={onDeleteSession}
            onResumeSession={onResumeSession}
            onTogglePin={onTogglePin}
            session={session}
            showProfile={showProfileTags}
          />
        )
      }

      return (
        <SidebarSessionRow
          branchStem={branchStem}
          isPinned={rowPinned}
          isSelected={isSelected}
          isWorking={isWorking}
          key={session.id}
          onArchive={() => onArchiveSession(session.id)}
          onBranch={onBranchSession ? () => onBranchSession(session.id, session.profile) : undefined}
          onDelete={() => onDeleteSession(session.id)}
          onPin={() => onTogglePin(sessionPinId(session))}
          onResume={() => onResumeSession(session.id)}
          reorderable={false}
          session={session}
          showProfile={showProfileTags}
        />
      )
    },
    [
      activeSessionId,
      isSessionPinned,
      onArchiveSession,
      onBranchSession,
      onDeleteSession,
      onResumeSession,
      onTogglePin,
      pinned,
      showProfileTags,
      workingSessionIdSet
    ]
  )

  // A single flat/virtual/lane list row — either a date divider or a session.
  const renderListRow = useCallback(
    (row: SidebarListRow, draggable: boolean) =>
      row.kind === 'divider' ? (
        <SidebarDateDivider key={row.key} label={sessionBucketLabel(row.bucket, dividerLabels)} />
      ) : (
        renderRow(row.entry.session, draggable, row.entry.branchStem)
      ),
    [dividerLabels, renderRow]
  )

  // Sessions inside repos/worktrees are date-ordered and static.
  const renderRows = useCallback(
    (items: SessionInfo[]) =>
      flattenSessionsWithBranches(items).map(({ branchStem, session }) => renderRow(session, false, branchStem)),
    [renderRow]
  )

  // Same as `renderRows`, but with date dividers folded in — used for
  // entered-project lanes so a lane spanning multiple days reads
  // chronologically, matching the flat recents list.
  const renderRowsDated = useCallback(
    (items: SessionInfo[]) => {
      const entries = flattenSessionsWithBranches(items)

      return (dateGrouped ? groupEntriesByRecency(entries) : toSessionRows(entries)).map(row =>
        renderListRow(row, false)
      )
    },
    [dateGrouped, renderListRow]
  )

  // Flat recents as list rows: grouped by recency when enabled, plain otherwise.
  const flatRows: SidebarListRow[] = useMemo(
    () => (dateGrouped ? groupEntriesByRecency(displayEntries) : toSessionRows(displayEntries)),
    [dateGrouped, displayEntries]
  )

  const flatVirtualized =
    !showEmptyState &&
    !groups?.length &&
    !projectOverview?.length &&
    !projectContent &&
    sessions.length >= VIRTUALIZE_THRESHOLD

  const virtualHasHeader = flatVirtualized && Boolean(scrollHeader)

  const sectionHeader = (
    <SidebarSectionHeader
      action={headerAction}
      collapsible={collapsible}
      icon={labelIcon}
      label={label}
      meta={labelMeta}
      onToggle={onToggle}
      open={sectionOpen}
    />
  )

  // First paint into the grouped view (e.g. the app restoring the Projects tab)
  // has flat recents in `sessions` but no tree yet. Show skeletons rather than
  // flashing the flat session list until the overview/content/groups resolve. A
  // background refresh keeps the prior tree, so this only fires when empty.
  const showProjectsSkeleton =
    projectsLoading && !hasProjectOverview && !hasProjectContent && !projectContent && !groups?.length

  let inner: React.ReactNode

  if (showProjectsSkeleton) {
    inner = <SidebarSessionSkeletons />
  } else if (projectContent) {
    // Entered a project: the back row is always present, then either the
    // (overlay-aware) content or a clean empty state — never a bare spinner or a
    // blank pane while lanes hydrate.
    inner = (
      <>
        {projectBackRow}
        {hasProjectContent ? (
          <EnteredProjectContent
            liveSessions={liveSessions}
            onNewSession={onNewSessionInWorkspace}
            project={projectContent}
            removedSessionIds={removedSessionIds}
            renderRows={renderRowsDated}
            repoWorktrees={projectRepoWorktrees}
          />
        ) : (
          emptyState
        )}
      </>
    )
  } else if (showEmptyState) {
    inner = emptyState
  } else if (projectOverview?.length) {
    // The model is already ordered (Home leads; then the default sort groups
    // explicit-before-auto, with a manual drag-order winning when present).
    // Render in that order and make rows drag-to-reorder when a handler is
    // wired — Home stays outside the sortable list, it's a fixture.
    const home = projectOverview[0]?.isNoProject ? projectOverview[0] : undefined
    const sortableProjects = home ? projectOverview.slice(1) : projectOverview
    const projectsDraggable = sortableProjects.length > 1 && !!onReorderProjects
    const Row = projectsDraggable ? SortableProjectOverviewRow : ProjectOverviewRow

    const projectRow = (project: SidebarProjectTree, Component: typeof ProjectOverviewRow) => (
      <Component
        activeProjectId={activeProjectId}
        key={project.id}
        onEnter={onEnterProject}
        onNewSession={onNewSessionInWorkspace}
        previewSessions={projectOverviewPreviews?.[project.id]}
        project={project}
        renderRows={renderRows}
      />
    )

    const rows = sortableProjects.map(project => projectRow(project, Row))

    inner = (
      <>
        {home && projectRow(home, ProjectOverviewRow)}
        {projectsDraggable && onReorderProjects ? (
          <ReorderableList
            ids={sortableProjects.map(project => project.id)}
            onReorder={onReorderProjects}
            sensors={dndSensors}
          >
            {rows}
          </ReorderableList>
        ) : (
          rows
        )}
      </>
    )
  } else if (groups?.length) {
    // Profile/source groups never reorder; render them flat with static rows.
    inner = groups.map(group => (
      <SidebarWorkspaceGroup
        group={group}
        key={group.id}
        onNewSession={onNewSessionInWorkspace}
        renderRows={renderRows}
      />
    ))
  } else if (flatVirtualized) {
    const virtualClassName = contentClassName
      ?.split(/\s+/)
      .filter(token => token && !/^(?:compact:|overflow-|overscroll-|sidebar-scroll-fade$|pb-)/.test(token))
      .join(' ')

    const wrapRows =
      sessionsDraggable && onReorderSessions
        ? (content: React.ReactNode) => (
            <ReorderableList ids={sessions.map(s => s.id)} onReorder={onReorderSessions} sensors={dndSensors}>
              {content}
            </ReorderableList>
          )
        : undefined

    inner = (
      <VirtualSessionList
        activeSessionId={activeSessionId}
        className={virtualClassName}
        isSessionPinned={isSessionPinned}
        onArchiveSession={onArchiveSession}
        onBranchSession={onBranchSession}
        onDeleteSession={onDeleteSession}
        onResumeSession={onResumeSession}
        onTogglePin={onTogglePin}
        pinned={pinned}
        rows={flatRows}
        scrollFooter={
          footer || scrollFooter ? (
            <>
              {footer}
              {scrollFooter}
            </>
          ) : undefined
        }
        scrollHeader={
          virtualHasHeader ? (
            <>
              {scrollHeader}
              {sectionHeader}
            </>
          ) : undefined
        }
        showProfileTags={showProfileTags}
        sortable={sessionsDraggable}
        workingSessionIdSet={workingSessionIdSet}
        wrapRows={wrapRows}
      />
    )
  } else if (sessionsDraggable && onReorderSessions) {
    inner = (
      <ReorderableList ids={sessions.map(s => s.id)} onReorder={onReorderSessions} sensors={dndSensors}>
        {flatRows.map(row => renderListRow(row, true))}
      </ReorderableList>
    )
  } else {
    inner = flatRows.map(row => renderListRow(row, false))
  }

  // The virtualizer owns its own scroller, fade, and bottom padding. Strip
  // overflow-x-hidden / overflow-y-auto / overscroll-contain / sidebar-scroll-fade
  // / pb-* and replace with overflow-visible so the CSS Overflow spec doesn't
  // coerce overflow-y: visible back to auto next to overflow-x: hidden.
  const resolvedContentClassName = flatVirtualized
    ? cn(
        contentClassName
          ?.split(/\s+/)
          .filter(token => token && !/^(?:overflow-|overscroll-|sidebar-scroll-fade$|pb-)/.test(token))
          .join(' '),
        'overflow-visible'
      )
    : contentClassName

  const isFlexFill = Boolean(contentClassName?.includes('flex-1'))
  const disableHeightCollapse = flatVirtualized || sessions.length > 40
  const scrollContentRef = useRef<HTMLDivElement | null>(null)

  const hasScrollFade =
    !flatVirtualized && Boolean(resolvedContentClassName?.split(/\s+/).includes('sidebar-scroll-fade'))

  useEffect(() => {
    const node = scrollContentRef.current

    if (!node || !hasScrollFade) {
      return
    }

    const syncScrollTop = () => {
      const next = node.scrollTop > 2 ? 'true' : 'false'

      if (node.dataset.scrolledTop !== next) {
        node.dataset.scrolledTop = next
      }
    }

    syncScrollTop()
    node.addEventListener('scroll', syncScrollTop, { passive: true })

    return () => node.removeEventListener('scroll', syncScrollTop)
  }, [hasScrollFade, isFlexFill, sectionOpen])

  return (
    <RenameSessionDialogHost>
      <SidebarGroup className={rootClassName}>
        {!virtualHasHeader && sectionHeader}
        {isFlexFill ? (
          sectionOpen && (
            <SidebarGroupContent
              className={cn(
                resolvedContentClassName,
                collapsible && 'animate-in fade-in-0 slide-in-from-top-1 duration-150'
              )}
              ref={hasScrollFade ? scrollContentRef : undefined}
            >
              {inner}
              {!flatVirtualized && footer}
              {!flatVirtualized && scrollFooter}
            </SidebarGroupContent>
          )
        ) : (
          <CollapsibleMotion disabled={disableHeightCollapse} open={sectionOpen}>
            <SidebarGroupContent
              className={resolvedContentClassName}
              ref={hasScrollFade ? scrollContentRef : undefined}
            >
              {inner}
              {!flatVirtualized && footer}
              {!flatVirtualized && scrollFooter}
            </SidebarGroupContent>
          </CollapsibleMotion>
        )}
      </SidebarGroup>
    </RenameSessionDialogHost>
  )
}

interface SortableSessionRowProps {
  session: SessionInfo
  isPinned: boolean
  isSelected: boolean
  isWorking: boolean
  onArchiveSession: (sessionId: string) => void
  onBranchSession?: (sessionId: string, profile?: string) => void
  onDeleteSession: (sessionId: string) => void
  onResumeSession: (sessionId: string) => void
  onTogglePin: (sessionId: string) => void
  showProfile?: boolean
}

const SortableSidebarSessionRow = memo(function SortableSidebarSessionRow({
  isPinned,
  isSelected,
  isWorking,
  onArchiveSession,
  onBranchSession,
  onDeleteSession,
  onResumeSession,
  onTogglePin,
  session,
  showProfile
}: SortableSessionRowProps) {
  const sortableBindings = useSortableBindings(session.id)

  return (
    <SidebarSessionRow
      isPinned={isPinned}
      isSelected={isSelected}
      isWorking={isWorking}
      onArchive={() => onArchiveSession(session.id)}
      onBranch={onBranchSession ? () => onBranchSession(session.id, session.profile) : undefined}
      onDelete={() => onDeleteSession(session.id)}
      onPin={() => onTogglePin(sessionPinId(session))}
      onResume={() => onResumeSession(session.id)}
      session={session}
      showProfile={showProfile}
      {...sortableBindings}
    />
  )
})

function SortableProjectOverviewRow(props: React.ComponentProps<typeof ProjectOverviewRow>) {
  return <ProjectOverviewRow {...props} {...useSortableBindings(props.project.id)} />
}
