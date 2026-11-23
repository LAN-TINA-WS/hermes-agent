import { atom, type WritableAtom } from 'nanostores'

export const DEFAULT_THREAD_SCROLL_SCOPE = 'main'

interface ThreadScrollScopeState {
  $jumpButtonVisible: WritableAtom<boolean>
  $scrolledUp: WritableAtom<boolean>
  editCloseHandlers: Set<() => void>
  editOpenHandlers: Set<() => void>
  scrollHandlers: Set<() => void>
}

const scopes = new Map<string, ThreadScrollScopeState>()

function createScopeState(): ThreadScrollScopeState {
  return {
    $jumpButtonVisible: atom(false),
    $scrolledUp: atom(false),
    editCloseHandlers: new Set(),
    editOpenHandlers: new Set(),
    scrollHandlers: new Set()
  }
}

function getScope(scope = DEFAULT_THREAD_SCROLL_SCOPE): ThreadScrollScopeState {
  const key = scope || DEFAULT_THREAD_SCROLL_SCOPE
  let entry = scopes.get(key)

  if (!entry) {
    entry = createScopeState()
    scopes.set(key, entry)
  }

  return entry
}

const mainScope = getScope(DEFAULT_THREAD_SCROLL_SCOPE)

// "Is the thread parked at the bottom" is owned by use-stick-to-bottom inside
// ThreadMessageList (the scroll container). That state lives only in that
// subtree, so ThreadMessageList mirrors it into these atoms for the composer,
// status stack, and floating jump button — all of which render OUTSIDE the thread.
//
// Scoped per surface (`main` or `tile:<storedSessionId>`) so scrolling, jumping,
// closing, or editing in one pane never bleeds into sibling panes.
export const $threadScrolledUp = mainScope.$scrolledUp
export const $threadJumpButtonVisible = mainScope.$jumpButtonVisible

export function getThreadScrollAtoms(scope = DEFAULT_THREAD_SCROLL_SCOPE): {
  $jumpButtonVisible: WritableAtom<boolean>
  $scrolledUp: WritableAtom<boolean>
} {
  const entry = getScope(scope)

  return {
    $jumpButtonVisible: entry.$jumpButtonVisible,
    $scrolledUp: entry.$scrolledUp
  }
}

// Skip no-op writes so subscribers don't churn on every scroll tick.
const writeBool = (target: WritableAtom<boolean>, value: boolean) => {
  if (target.get() !== value) {
    target.set(value)
  }
}

export const setThreadAtBottom = (isAtBottom: boolean, scope = DEFAULT_THREAD_SCROLL_SCOPE) => {
  const entry = getScope(scope)
  writeBool(entry.$scrolledUp, !isAtBottom)
  writeBool(entry.$jumpButtonVisible, !isAtBottom)
}

export const resetThreadScroll = (scope = DEFAULT_THREAD_SCROLL_SCOPE) => setThreadAtBottom(true, scope)

export const dropThreadScrollScope = (scope: string) => {
  if (!scope || scope === DEFAULT_THREAD_SCROLL_SCOPE) {
    return
  }

  const entry = scopes.get(scope)

  if (!entry) {
    return
  }

  entry.scrollHandlers.clear()
  entry.editOpenHandlers.clear()
  entry.editCloseHandlers.clear()
  scopes.delete(scope)
}

// Cross-component bridge: the jump button lives by the composer, the viewport's
// `scrollToBottom` lives inside the thread. The bridge registers a handler; the
// button fires it. Mirrors the composer focus/insert emitter pattern.
export const onScrollToBottomRequest = (handler: () => void, scope = DEFAULT_THREAD_SCROLL_SCOPE) => {
  const { scrollHandlers } = getScope(scope)
  scrollHandlers.add(handler)

  return () => void scrollHandlers.delete(handler)
}

export const requestScrollToBottom = (scope = DEFAULT_THREAD_SCROLL_SCOPE) =>
  getScope(scope).scrollHandlers.forEach(handler => handler())

// Inline edit grows a sticky human bubble. Fire on pointerdown so the viewport
// escapes stick-to-bottom before focus/layout; close clears the edit flag when
// the inline composer unmounts.
export const onThreadEditOpen = (handler: () => void, scope = DEFAULT_THREAD_SCROLL_SCOPE) => {
  const { editOpenHandlers } = getScope(scope)
  editOpenHandlers.add(handler)

  return () => void editOpenHandlers.delete(handler)
}

export const notifyThreadEditOpen = (scope = DEFAULT_THREAD_SCROLL_SCOPE) =>
  getScope(scope).editOpenHandlers.forEach(handler => handler())

export const onThreadEditClose = (handler: () => void, scope = DEFAULT_THREAD_SCROLL_SCOPE) => {
  const { editCloseHandlers } = getScope(scope)
  editCloseHandlers.add(handler)

  return () => void editCloseHandlers.delete(handler)
}

export const notifyThreadEditClose = (scope = DEFAULT_THREAD_SCROLL_SCOPE) =>
  getScope(scope).editCloseHandlers.forEach(handler => handler())
