import { useStore } from '@nanostores/react'
import { IconLayoutAlignCenter, IconLayoutAlignLeft, IconLayoutAlignRight } from '@tabler/icons-react'
import { useLocation } from 'react-router'

import { SessionStatusDot } from '@/app/chat/session-status-dot'
import { appViewForPath, isOverlayView } from '@/app/routes'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { sessionTitle } from '@/lib/chat-runtime'
import { normalizeDisplayPath } from '@/lib/display-path'
import { triggerHaptic } from '@/lib/haptics'
import { FolderOpen } from '@/lib/icons'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $currentCwd, $sessions, sessionMatchesStoredId } from '@/store/session'
import { $focusedSessionState, $focusedStoredSessionId } from '@/store/session-states'
import { $titlebarAlign, cycleTitlebarAlign, type TitlebarAlign } from '@/store/titlebar-align'

function folderLeaf(raw: string): string {
  const normalized = normalizeDisplayPath(raw)

  if (!normalized) {
    return ''
  }

  const parts = normalized.split('/').filter(Boolean)

  return parts.at(-1) ?? normalized
}

function AlignCycleButton({ align }: { align: TitlebarAlign }) {
  const { t } = useI18n()

  const Icon =
    align === 'left'
      ? IconLayoutAlignLeft
      : align === 'right'
        ? IconLayoutAlignRight
        : IconLayoutAlignCenter

  const label = t.shellExtras.titlebarAlignTips[align]

  return (
    <Tip label={label}>
      <button
        aria-label={label}
        className="ml-0.5 grid size-5 shrink-0 cursor-pointer place-items-center rounded-full text-(--ui-text-tertiary) opacity-55 transition hover:bg-(--chrome-action-hover) hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/titlebar-pill:opacity-90"
        onClick={() => {
          triggerHaptic('selection')
          cycleTitlebarAlign()
        }}
        type="button"
      >
        <Icon className="size-3" stroke={1.8} />
      </button>
    </Tip>
  )
}

export function TitlebarCenter() {
  const { t } = useI18n()
  const align = useStore($titlebarAlign)
  const location = useLocation()
  const view = appViewForPath(location.pathname)
  const focusedId = useStore($focusedStoredSessionId)
  const focusedCwd = useStoreSelector($focusedSessionState, s => s?.cwd ?? '')
  const fallbackCwd = useStore($currentCwd)

  // Narrow primitive selectors so unrelated $sessions updates during streaming
  // or polling never force TitlebarCenter to re-render.
  const storedTitle = useStoreSelector($sessions, list => {
    if (!focusedId) {
      return ''
    }

    const session = list.find(item => sessionMatchesStoredId(item, focusedId))

    return session ? sessionTitle(session) : ''
  })

  const storedCwd = useStoreSelector($sessions, list => {
    if (!focusedId) {
      return ''
    }

    const session = list.find(item => sessionMatchesStoredId(item, focusedId))

    return session?.cwd ?? ''
  })

  if (isOverlayView(view)) {
    return null
  }

  if (view !== 'chat') {
    const pageTitle =
      view === 'skills'
        ? t.sidebar.nav.skills
        : view === 'messaging'
          ? t.sidebar.nav.messaging
          : view === 'artifacts'
            ? t.sidebar.nav.artifacts
            : null

    if (!pageTitle) {
      return null
    }

    return (
      <div
        className="group/titlebar-pill flex h-6 max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-full border border-(--ui-stroke-tertiary)/55 bg-(--ui-bg-tertiary)/45 px-3 text-xs font-medium text-foreground/90 select-none"
        data-slot="titlebar-center-pill"
      >
        <Tip label={pageTitle}>
          <span className="min-w-0 truncate">{pageTitle}</span>
        </Tip>
        <AlignCycleButton align={align} />
      </div>
    )
  }

  const cwd = focusedCwd || storedCwd || fallbackCwd || ''
  const leaf = folderLeaf(cwd)
  const title = storedTitle || null

  if (!title && !leaf) {
    return null
  }

  return (
    <div
      className="group/titlebar-pill flex h-6 max-w-full min-w-0 items-center gap-2 overflow-hidden rounded-full border border-(--ui-stroke-tertiary)/55 bg-(--ui-bg-tertiary)/45 px-3 text-xs select-none"
      data-slot="titlebar-center-pill"
    >
      {title && focusedId && (
        <span className="flex min-w-0 items-center gap-1.5">
          <SessionStatusDot storedSessionId={focusedId} />
          <Tip label={title}>
            <span className="truncate font-medium text-foreground/90">{title}</span>
          </Tip>
        </span>
      )}
      {title && leaf && <span aria-hidden="true" className="h-3 w-px shrink-0 bg-(--ui-stroke-tertiary)/80" />}
      {leaf && (
        <Tip label={normalizeDisplayPath(cwd)}>
          <span className="flex min-w-0 shrink items-center gap-1 text-[0.72rem] text-(--ui-text-secondary)">
            <FolderOpen className="size-3 shrink-0 opacity-75" />
            <span className="max-w-[10rem] truncate">{leaf}</span>
          </span>
        </Tip>
      )}
      <AlignCycleButton align={align} />
    </div>
  )
}
