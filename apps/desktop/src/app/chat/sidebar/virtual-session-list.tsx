import { useSortable } from '@dnd-kit/sortable'
import { useStore } from '@nanostores/react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { type CSSProperties, type FC, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { type SidebarListRow } from '@/lib/session-date-groups'
import { sessionBucketLabel } from '@/lib/time'
import { cn } from '@/lib/utils'
import { $fontSize } from '@/store/font-size'
import { sessionPinId } from '@/store/session'

import { SidebarDateDivider } from './chrome'
import { SidebarSessionRow } from './session-row'

interface SessionRowCommonProps {
  branchStem?: string
  isPinned: boolean
  isSelected: boolean
  isWorking: boolean
  onArchive: () => void
  onBranch?: () => void
  onDelete: () => void
  onPin: () => void
  onResume: () => void
  reorderable?: boolean
  showProfile?: boolean
}

export interface VirtualSessionListProps {
  activeSessionId: null | string
  className?: string
  rows: SidebarListRow[]
  onArchiveSession: (sessionId: string) => void
  onBranchSession?: (sessionId: string, profile?: string) => void
  onDeleteSession: (sessionId: string) => void
  onResumeSession: (sessionId: string) => void
  onTogglePin: (sessionId: string) => void
  pinned: boolean
  isSessionPinned?: (session: SessionInfo) => boolean
  /** Leading sections (e.g. Pinned + section header) that scroll INSIDE the same scroller above virtualized rows. */
  scrollHeader?: ReactNode
  scrollFooter?: ReactNode
  showProfileTags?: boolean
  sortable: boolean
  /** Optional wrapper around ONLY the virtualized rows block (keeps sibling DndContexts in scrollHeader un-nested). */
  wrapRows?: (content: ReactNode) => ReactNode
  workingSessionIdSet: Set<string>
}

const OVERSCAN_ROWS = 12

export const VirtualSessionList: FC<VirtualSessionListProps> = ({
  activeSessionId,
  className,
  rows: listRows,
  onArchiveSession,
  onBranchSession,
  onDeleteSession,
  onResumeSession,
  onTogglePin,
  pinned,
  isSessionPinned,
  scrollHeader,
  scrollFooter,
  showProfileTags = false,
  sortable,
  wrapRows,
  workingSessionIdSet
}) => {
  const { t } = useI18n()
  const dividerLabels = t.sidebar.dateDivider
  const fontSize = useStore($fontSize)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const headerRef = useRef<HTMLDivElement | null>(null)
  const [scrollMargin, setScrollMargin] = useState(0)

  useLayoutEffect(() => {
    const header = headerRef.current

    if (!header || !scrollHeader) {
      setScrollMargin(0)

      return
    }

    const syncHeight = () => {
      const next = Math.round(header.getBoundingClientRect().height || header.offsetHeight)
      setScrollMargin(prev => (prev === next ? prev : next))
    }

    syncHeight()

    if (typeof ResizeObserver === 'undefined') {
      return
    }

    const ro = new ResizeObserver(syncHeight)
    ro.observe(header)

    return () => ro.disconnect()
  }, [scrollHeader])

  // Toggle data-scrolled-top directly on the DOM node (zero React re-renders on scroll)
  // so the top scroll feather activates smoothly only once scrolled past 2px.
  useEffect(() => {
    const node = scrollerRef.current

    if (!node) {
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
  }, [])

  const virtualizer = useVirtualizer({
    count: listRows.length,
    estimateSize: () => Math.max(28, Math.ceil(fontSize * 1.375) + 6),
    gap: 2,
    getItemKey: index => {
      const row = listRows[index]

      return row ? (row.kind === 'divider' ? row.key : row.entry.session.id) : index
    },
    getScrollElement: () => scrollerRef.current,
    // jsdom-friendly default; the real rect takes over on first observe.
    initialRect: { height: 600, width: 240 },
    overscan: OVERSCAN_ROWS,
    scrollMargin
  })

  useEffect(() => $fontSize.listen(() => virtualizer.measure()), [virtualizer])
  useEffect(() => {
    virtualizer.measure()
  }, [scrollMargin, virtualizer])

  const virtualItems = virtualizer.getVirtualItems()
  const totalSize = virtualizer.getTotalSize()
  const appliedMargin = virtualizer.options.scrollMargin
  const paddingTop = virtualItems.length > 0 ? Math.max(0, virtualItems[0].start - appliedMargin) : 0
  const lastRelativeEnd =
    virtualItems.length > 0 ? Math.max(0, virtualItems[virtualItems.length - 1].end - appliedMargin) : 0
  const paddingBottom = Math.max(0, totalSize - lastRelativeEnd)

  const rows = virtualItems.map(virtualItem => {
    const row = listRows[virtualItem.index]

    if (!row) {
      return null
    }

    // Dividers are non-sortable, self-measured rows interleaved with sessions.
    if (row.kind === 'divider') {
      return (
        <SidebarDateDivider
          data-index={virtualItem.index}
          key={row.key}
          label={sessionBucketLabel(row.bucket, dividerLabels)}
          ref={virtualizer.measureElement}
        />
      )
    }

    const { branchStem, session } = row.entry
    const reorderable = sortable && !branchStem

    const commonProps: SessionRowCommonProps = {
      branchStem,
      isPinned: isSessionPinned ? isSessionPinned(session) : pinned,
      isSelected: session.id === activeSessionId,
      isWorking: workingSessionIdSet.has(session.id),
      onArchive: () => onArchiveSession(session.id),
      onBranch: onBranchSession ? () => onBranchSession(session.id, session.profile) : undefined,
      onDelete: () => onDeleteSession(session.id),
      onPin: () => onTogglePin(sessionPinId(session)),
      onResume: () => onResumeSession(session.id),
      reorderable,
      showProfile: showProfileTags
    }

    return reorderable ? (
      <VirtualSortableRow
        index={virtualItem.index}
        key={session.id}
        measureRef={virtualizer.measureElement}
        rowProps={commonProps}
        session={session}
      />
    ) : (
      <SidebarSessionRow
        {...commonProps}
        data-index={virtualItem.index}
        key={session.id}
        ref={virtualizer.measureElement}
        session={session}
      />
    )
  })

  // Strip compact/overflow/fade/bottom-padding overrides so VirtualSessionList
  // owns a single scroller, single scroll fade, and single bottom padding.
  const scrollerClassName = className
    ?.split(/\s+/)
    .filter(token => token && !/^(?:compact:|overflow-|overscroll-|sidebar-scroll-fade$|pb-)/.test(token))
    .join(' ')

  const rowsContent = (
    <div
      className="grid gap-0.5 pt-1"
      style={{
        paddingBottom: `${paddingBottom + (scrollFooter ? 4 : 20)}px`,
        paddingTop: paddingTop > 0 ? `${paddingTop + 4}px` : undefined
      }}
    >
      {rows}
    </div>
  )

  return (
    <div
      className={cn(
        'sidebar-scroll-fade relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain',
        scrollerClassName
      )}
      ref={scrollerRef}
    >
      {scrollHeader ? <div ref={headerRef}>{scrollHeader}</div> : null}
      {wrapRows ? wrapRows(rowsContent) : rowsContent}
      {scrollFooter ? <div className="pb-5">{scrollFooter}</div> : null}
    </div>
  )
}

interface VirtualSortableRowProps {
  index: number
  measureRef: (node: Element | null) => void
  rowProps: SessionRowCommonProps
  session: SessionInfo
}

function VirtualSortableRow({ index, measureRef, rowProps, session }: VirtualSortableRowProps) {
  const { attributes, isDragging, listeners, setNodeRef, transform, transition } = useSortable({ id: session.id })

  // Merge dnd-kit's setNodeRef with the virtualizer's measureElement so
  // the row participates in both DnD hit-testing and TanStack height
  // measurement.
  const refMerged = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node)
      measureRef(node)
    },
    [measureRef, setNodeRef]
  )

  const dragHandleProps = useMemo(() => ({ ...attributes, ...listeners }), [attributes, listeners])
  const transformY = transform ? Math.round(transform.y) : null
  const resolvedTransition = isDragging ? undefined : transition

  const style = useMemo<CSSProperties | undefined>(() => {
    if (transformY === null && !resolvedTransition && !isDragging) {
      return undefined
    }

    return {
      transform: transformY !== null ? `translate3d(0px, ${transformY}px, 0)` : undefined,
      transition: resolvedTransition,
      willChange: isDragging ? 'transform' : undefined
    }
  }, [isDragging, resolvedTransition, transformY])

  return (
    <SidebarSessionRow
      {...rowProps}
      data-index={index}
      dragging={isDragging}
      dragHandleProps={dragHandleProps}
      ref={refMerged}
      reorderable
      session={session}
      style={style}
    />
  )
}
