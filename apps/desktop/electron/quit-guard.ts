// Quitting with a turn in flight kills the backend mid-tool-call: the work is
// lost, and anything the agent had half-written to disk stays half-written.
// Renderers publish what they're running; the main process asks before it lets
// that go. The decision + copy live here (pure, testable) so main.ts only owns
// the IPC and the dialog call.

import { type ElectronLocale, tElectron } from './i18n'

const MAX_LISTED = 4

export interface ActiveWork {
  /** Titles of sessions running a turn. Untitled sessions contribute a count only. */
  titles: string[]
  /** Running turns, including untitled ones — always >= titles.length. */
  count: number
}

export const NO_ACTIVE_WORK: ActiveWork = { count: 0, titles: [] }

/** Coerce an IPC payload from an untrusted renderer into an ActiveWork. */
export function normalizeActiveWork(payload: unknown): ActiveWork {
  if (!payload || typeof payload !== 'object') {
    return NO_ACTIVE_WORK
  }

  const raw = payload as { count?: unknown; titles?: unknown }

  const titles = Array.isArray(raw.titles)
    ? raw.titles
        .filter((title): title is string => typeof title === 'string')
        .map(title => title.trim())
        .filter(Boolean)
    : []

  const count = typeof raw.count === 'number' && Number.isFinite(raw.count) ? Math.max(0, Math.floor(raw.count)) : 0

  return { count: Math.max(count, titles.length), titles }
}

/** Merge every window's report into one. Windows can show the same session. */
export function mergeActiveWork(reports: Iterable<ActiveWork>): ActiveWork {
  const titles: string[] = []
  let count = 0

  for (const report of reports) {
    count = Math.max(count, report.count)

    for (const title of report.titles) {
      if (!titles.includes(title)) {
        titles.push(title)
      }
    }
  }

  return { count: Math.max(count, titles.length), titles }
}

export interface QuitPrompt {
  detail: string
  message: string
}

/**
 * The confirmation to show, or null when quitting should just proceed.
 *
 * `quittingForHandoff` covers the update / swap / uninstall relaunches: those
 * are the app replacing itself, not the user walking away, and a modal there
 * would strand the detached script waiting on a PID that never exits.
 */
export function quitPromptFor(
  work: ActiveWork,
  quittingForHandoff: boolean,
  locale?: ElectronLocale
): null | QuitPrompt {
  if (quittingForHandoff || work.count < 1) {
    return null
  }

  const listed = work.titles.slice(0, MAX_LISTED)
  const remaining = work.count - listed.length
  const lines = listed.map(title => `• ${title}`)

  if (remaining > 0) {
    lines.push(
      remaining === 1
        ? tElectron('quitGuard.moreOne', undefined, locale)
        : tElectron('quitGuard.moreMany', { count: remaining }, locale)
    )
  }

  return {
    detail: [lines.join('\n'), lines.length > 0 ? '' : null, tElectron('quitGuard.detail', undefined, locale)]
      .filter(line => line !== null)
      .join('\n')
      .trim(),
    message:
      work.count === 1
        ? tElectron('quitGuard.workingOne', undefined, locale)
        : tElectron('quitGuard.workingMany', { count: work.count }, locale)
  }
}

export interface QuitEventLike {
  preventDefault: () => void
}

export interface QuitParentWindowLike {
  isDestroyed: () => boolean
  isVisible?: () => boolean
}

export interface BeforeQuitControllerDeps<TParent extends QuitParentWindowLike = QuitParentWindowLike> {
  skipQuitConfirm?: boolean
  getActiveWork: () => ActiveWork
  isQuittingForHandoff: () => boolean
  getParentWindow: () => TParent | null | undefined
  showPrompt: (parent: TParent | null, prompt: QuitPrompt) => Promise<{ response: number }>
  hasPendingSsh: () => boolean
  runSshTeardown: () => Promise<void>
  runSyncTeardown: () => void
  retriggerQuit: () => void
}

export interface BeforeQuitController<TParent extends QuitParentWindowLike = QuitParentWindowLike> {
  heldQuitForActiveWork: (event: QuitEventLike, preferredParent?: TParent | null) => boolean
  handleBeforeQuit: (event: QuitEventLike) => void
  getState: () => {
    quitPromptOpen: boolean
    quitConfirmedWithActiveWork: boolean
    sshQuitTeardownDone: boolean
    sshQuitTeardownInFlight: boolean
  }
}

function usableParentWindow<TParent extends QuitParentWindowLike>(
  candidate: TParent | null | undefined
): TParent | null {
  if (!candidate || candidate.isDestroyed()) {
    return null
  }

  if (typeof candidate.isVisible === 'function' && !candidate.isVisible()) {
    return null
  }

  return candidate
}

export function createBeforeQuitController<TParent extends QuitParentWindowLike = QuitParentWindowLike>(
  deps: BeforeQuitControllerDeps<TParent>
): BeforeQuitController<TParent> {
  let quitPromptOpen = false
  let quitConfirmedWithActiveWork = false
  let sshQuitTeardownDone = false
  let sshQuitTeardownInFlight = false

  const heldQuitForActiveWork = (event: QuitEventLike, preferredParent?: TParent | null): boolean => {
    if (deps.skipQuitConfirm || quitConfirmedWithActiveWork) {
      return false
    }

    if (quitPromptOpen) {
      event.preventDefault()

      return true
    }

    const prompt = quitPromptFor(deps.getActiveWork(), deps.isQuittingForHandoff())

    if (!prompt) {
      return false
    }

    // Prefer a visible non-destroyed chat window, falling back to a parentless
    // dialog (null) rather than binding to a hidden auxiliary window (modal deadlock)
    // or silently bypassing confirmation on Windows close-button exit.
    const parent = usableParentWindow(preferredParent) ?? usableParentWindow(deps.getParentWindow())

    event.preventDefault()
    quitPromptOpen = true

    void deps
      .showPrompt(parent, prompt)
      .then(({ response }) => {
        quitPromptOpen = false

        if (response === 1) {
          quitConfirmedWithActiveWork = true
          deps.retriggerQuit()
        }
      })
      .catch(() => {
        quitPromptOpen = false
        quitConfirmedWithActiveWork = true
        deps.retriggerQuit()
      })

    return true
  }

  return {
    getState() {
      return {
        quitConfirmedWithActiveWork,
        quitPromptOpen,
        sshQuitTeardownDone,
        sshQuitTeardownInFlight
      }
    },

    handleBeforeQuit(event: QuitEventLike): void {
      if (heldQuitForActiveWork(event)) {
        return
      }

      if (deps.hasPendingSsh() && !sshQuitTeardownDone) {
        event.preventDefault()

        if (sshQuitTeardownInFlight) {
          return
        }

        sshQuitTeardownInFlight = true
        void deps
          .runSshTeardown()
          .catch(() => {})
          .finally(() => {
            sshQuitTeardownInFlight = false
            sshQuitTeardownDone = true
            deps.retriggerQuit()
          })

        return
      }

      deps.runSyncTeardown()
    },

    heldQuitForActiveWork
  }
}
