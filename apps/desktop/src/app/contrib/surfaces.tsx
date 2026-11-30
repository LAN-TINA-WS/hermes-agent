/**
 * Wiring surfaces — each pane is its own memoized component. Every surface
 * reads the reactive state it renders from at the leaf (its own atom
 * subscriptions) and reaches the controller's callbacks through the stable
 * `actions` bag, so a state change scoped to one surface (or a bare
 * wiring-controller tick) never re-renders another. This is what keeps the
 * layout tree's zones independently rendered — the whole point of the shell.
 */

import { useStore } from '@nanostores/react'
import { type ComponentProps, lazy, memo, type ReactNode, Suspense, useEffect, useMemo, useRef } from 'react'
import { Navigate, useLocation, useParams } from 'react-router'

import { PageLoader } from '@/components/page-loader'
import { hiddenPaneProps, PaneVisibleContext, usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { ContribBoundary } from '@/contrib/react/boundary'
import { useContributions } from '@/contrib/react/use-contributions'
import { $activeGatewayProfile } from '@/store/profile'
import { $freshDraftReady, $gatewayState } from '@/store/session'

import { ChatView } from '../chat'
import { ChatSidebar } from '../chat/sidebar'
import { TerminalPaneChrome } from '../right-sidebar/terminal/chrome'
import {
  appViewForPath,
  contributedRoutes,
  isOverlayView,
  NEW_CHAT_ROUTE,
  routePathname,
  ROUTES_AREA,
  routeSessionId,
  sessionRoute
} from '../routes'
import { useStatusSnapshot } from '../shell/hooks/use-status-snapshot'
import { useStatusbarItems } from '../shell/hooks/use-statusbar-items'
import { ModelMenuPanel } from '../shell/model-menu-panel'
import { StatusbarControls } from '../shell/statusbar-controls'

import { latestChatActions, latestSidebarActions } from './latest-actions'
import { setStatusbarItemGroup, useStatusbarContributions } from './panes'
import type { SidebarActions, WiringActions } from './types'

// Same lazy-view split as DesktopController — pages load on demand and stay
// mounted once visited so return switches are instant (<16ms). Overlay views
// (agents/settings/…) are the controller's and stay in wiring.tsx.
const loadArtifactsView = () => import('../artifacts')
const loadMessagingView = () => import('../messaging')
const loadSkillsView = () => import('../skills')

const MemoChatView = memo(ChatView)
const ArtifactsView = memo(lazy(async () => ({ default: (await loadArtifactsView()).ArtifactsView })))
const MessagingView = memo(lazy(async () => ({ default: (await loadMessagingView()).MessagingView })))
const SkillsView = memo(lazy(async () => ({ default: (await loadSkillsView()).SkillsView })))

const SKILLS_PAGE_ELEMENT = <SkillsView setStatusbarItemGroup={setStatusbarItemGroup} />
const MESSAGING_PAGE_ELEMENT = <MessagingView setStatusbarItemGroup={setStatusbarItemGroup} />
const ARTIFACTS_PAGE_ELEMENT = <ArtifactsView setStatusbarItemGroup={setStatusbarItemGroup} />

let workspacePagesPrefetched = false

type WorkspacePageId = 'artifacts' | 'messaging' | 'skills'
type ActiveWorkspaceSurface = 'chat' | WorkspacePageId | `contrib:${string}`

const LEGACY_SESSION_RE = /^\/sessions\/([^/]+)$/

const KeepAliveWorkspacePage = memo(function KeepAliveWorkspacePage({
  active,
  children,
  parentVisible
}: {
  active: boolean
  children: ReactNode
  parentVisible: boolean
}) {
  // FULL-PAGE views (not chat) mark the zone body `data-zone-no-header`: a
  // page is not a tab-able surface, so the zone's double-click header toggle
  // stands down while one is showing (see onZoneDoubleClick).
  return (
    <PaneVisibleContext.Provider value={parentVisible && active}>
      <div
        aria-hidden={!active || undefined}
        className={active ? 'contents' : 'hidden'}
        data-zone-no-header={active ? '' : undefined}
        {...hiddenPaneProps(!active)}
      >
        <Suspense fallback={<PageLoader />}>{children}</Suspense>
      </div>
    </PaneVisibleContext.Provider>
  )
})

export function LegacySessionRedirect() {
  const { sessionId } = useParams()

  return <Navigate replace to={sessionId ? sessionRoute(sessionId) : NEW_CHAT_ROUTE} />
}

export const SidebarSurface = memo(function SidebarSurface({
  actions,
  currentView
}: {
  actions: SidebarActions
  currentView: ComponentProps<typeof ChatSidebar>['currentView']
}) {
  const latestActions = useMemo(() => latestSidebarActions(actions), [actions])

  return <ChatSidebar currentView={currentView} {...latestActions} />
})

export const TerminalSurface = memo(function TerminalSurface() {
  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-(--ui-terminal-surface-background)">
      <TerminalPaneChrome />
    </div>
  )
})

/** Owns the statusbar's own data hooks (status snapshot poll, contributed
 *  items) so its 15s refresh — and any statusbar-only churn — re-renders the
 *  bar alone, never the chat/sidebar/terminal. */
export const StatusbarSurface = memo(function StatusbarSurface({
  actions,
  agentsOpen,
  chatOpen,
  commandCenterOpen
}: {
  actions: WiringActions
  agentsOpen: boolean
  chatOpen: boolean
  commandCenterOpen: boolean
}) {
  const gatewayState = useStore($gatewayState)
  const freshDraftReady = useStore($freshDraftReady)
  const { inferenceStatus, statusSnapshot } = useStatusSnapshot(gatewayState, actions.requestGateway)
  const extraLeftItems = useStatusbarContributions('left')
  const extraRightItems = useStatusbarContributions('right')

  const { leftStatusbarItems, statusbarItems } = useStatusbarItems({
    agentsOpen,
    chatOpen,
    commandCenterOpen,
    extraLeftItems,
    extraRightItems,
    freshDraftReady,
    gatewayState,
    inferenceStatus,
    openCommandCenterSection: actions.openCommandCenterSection,
    requestGateway: actions.requestGateway,
    statusSnapshot,
    toggleAgents: actions.toggleAgents,
    toggleCommandCenter: actions.toggleCommandCenter
  })

  return <StatusbarControls items={statusbarItems} leftItems={leftStatusbarItems} />
})

/** The workspace pane: the real route table (chat + full-page views + plugin
 *  routes). Subscribes to `$gatewayState` and ROUTES_AREA itself; the gateway
 *  instance + voice cap arrive as props so a reconnect/config load re-renders
 *  only this surface. ChatView subscribes to its own session atoms, so
 *  streaming never round-trips through the controller. */
export const ChatRoutesSurface = memo(function ChatRoutesSurface({
  actions,
  maxVoiceRecordingSeconds
}: {
  actions: WiringActions
  maxVoiceRecordingSeconds?: number
}) {
  const location = useLocation()
  const parentPaneVisible = usePaneVisible()
  const activeGatewayProfile = useStore($activeGatewayProfile)
  const gatewayState = useStore($gatewayState)
  useContributions(ROUTES_AREA)
  const routeContributions = contributedRoutes()

  // Warm lazy workspace chunks once the app is idle after boot so first visits
  // to Skills, Messaging, or Artifacts open without chunk-fetch stalls.
  useEffect(() => {
    if (workspacePagesPrefetched || typeof window === 'undefined') {
      return
    }

    let idleHandle: number | null = null

    const prefetch = () => {
      if (workspacePagesPrefetched) {
        return
      }

      workspacePagesPrefetched = true
      void loadSkillsView().catch(() => undefined)
      void loadMessagingView().catch(() => undefined)
      void loadArtifactsView().catch(() => undefined)
    }

    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleHandle = window.requestIdleCallback(prefetch, { timeout: 2000 })
      } else {
        prefetch()
      }
    }, 1500)

    return () => {
      window.clearTimeout(timer)

      if (idleHandle !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandle)
      }
    }
  }, [])

  // Recapture the live gateway instance whenever the connection state flips.
  // getGateway reads a controller ref, so gatewayState is the intentional
  // re-eval trigger (not a value the computation itself reads).
  const gateway = useMemo(
    () => actions.getGateway(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [actions, gatewayState]
  )

  const modelMenuContent = useMemo(
    () =>
      gatewayState === 'open' ? (
        <ModelMenuPanel
          gateway={gateway || undefined}
          onSelectModel={actions.selectModel}
          profile={activeGatewayProfile}
          requestGateway={actions.requestGateway}
        />
      ) : null,
    [actions, activeGatewayProfile, gateway, gatewayState]
  )

  const chatActions = useMemo(() => latestChatActions(actions), [actions])

  const pathname = routePathname(location.pathname)
  const view = appViewForPath(pathname)
  const isOverlay = isOverlayView(view)

  const lastSurfaceRef = useRef<ActiveWorkspaceSurface>('chat')
  const visitedPagesRef = useRef<Set<WorkspacePageId>>(new Set())

  let redirectTo: string | null = null
  let resolvedSurface: ActiveWorkspaceSurface = lastSurfaceRef.current

  if (pathname === '/new') {
    redirectTo = NEW_CHAT_ROUTE
    resolvedSurface = 'chat'
  } else {
    const legacyMatch = LEGACY_SESSION_RE.exec(pathname)

    if (legacyMatch) {
      redirectTo = sessionRoute(decodeURIComponent(legacyMatch[1]))
      resolvedSurface = 'chat'
    } else if (pathname === '/skills') {
      resolvedSurface = 'skills'
    } else if (pathname === '/messaging') {
      resolvedSurface = 'messaging'
    } else if (pathname === '/artifacts') {
      resolvedSurface = 'artifacts'
    } else if (isOverlay) {
      // Keep whichever workspace surface was showing underneath the overlay so
      // opening/closing Settings or Command Center never unmounts ChatView.
      resolvedSurface = lastSurfaceRef.current
    } else {
      const matchedContribution = routeContributions.find(route => route.path === pathname)

      if (matchedContribution) {
        resolvedSurface = `contrib:${matchedContribution.key}`
      } else if (pathname === NEW_CHAT_ROUTE || routeSessionId(pathname) !== null) {
        resolvedSurface = 'chat'
      } else {
        redirectTo = NEW_CHAT_ROUTE
        resolvedSurface = 'chat'
      }
    }
  }

  // If a previously visible contributed route was unloaded while an overlay was
  // open over it, fall back cleanly to Chat.
  const activeContributed = resolvedSurface.startsWith('contrib:')
    ? (routeContributions.find(route => `contrib:${route.key}` === resolvedSurface) ?? null)
    : null

  const activeSurface: ActiveWorkspaceSurface =
    resolvedSurface.startsWith('contrib:') && !activeContributed ? 'chat' : resolvedSurface

  if (!isOverlay && !redirectTo) {
    lastSurfaceRef.current = activeSurface
  }

  if (activeSurface === 'skills' || activeSurface === 'messaging' || activeSurface === 'artifacts') {
    visitedPagesRef.current.add(activeSurface)
  }

  const isChatActive = activeSurface === 'chat'
  const effectiveParentVisible = parentPaneVisible && !isOverlay
  const isChatVisible = effectiveParentVisible && isChatActive
  const visitedPages = visitedPagesRef.current

  return (
    <>
      {redirectTo ? <Navigate replace to={redirectTo} /> : null}

      <PaneVisibleContext.Provider value={isChatVisible}>
        <div
          aria-hidden={!isChatActive || undefined}
          className={isChatActive ? 'contents' : 'hidden'}
          {...hiddenPaneProps(!isChatActive)}
        >
          <MemoChatView
            gateway={gateway}
            maxVoiceRecordingSeconds={maxVoiceRecordingSeconds}
            modelMenuContent={modelMenuContent}
            {...chatActions}
          />
        </div>
      </PaneVisibleContext.Provider>

      {visitedPages.has('skills') && (
        <KeepAliveWorkspacePage active={activeSurface === 'skills'} parentVisible={effectiveParentVisible}>
          {SKILLS_PAGE_ELEMENT}
        </KeepAliveWorkspacePage>
      )}

      {visitedPages.has('messaging') && (
        <KeepAliveWorkspacePage active={activeSurface === 'messaging'} parentVisible={effectiveParentVisible}>
          {MESSAGING_PAGE_ELEMENT}
        </KeepAliveWorkspacePage>
      )}

      {visitedPages.has('artifacts') && (
        <KeepAliveWorkspacePage active={activeSurface === 'artifacts'} parentVisible={effectiveParentVisible}>
          {ARTIFACTS_PAGE_ELEMENT}
        </KeepAliveWorkspacePage>
      )}

      {activeContributed && (
        <KeepAliveWorkspacePage active parentVisible={effectiveParentVisible}>
          <ContribBoundary id={activeContributed.key}>{activeContributed.render()}</ContribBoundary>
        </KeepAliveWorkspacePage>
      )}
    </>
  )
})
