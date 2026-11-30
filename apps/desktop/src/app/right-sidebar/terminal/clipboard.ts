// Clipboard keybindings for the GUI terminal.
//
// xterm renders to a canvas, so its selection is not a DOM selection and the
// platform's own copy command has nothing to grab. Two mechanisms fix that:
// this key map (explicit chords) and `mirrorSelection` below (which hands the
// selection to the OS through xterm's hidden helper textarea, so the Edit menu,
// ⌘C on macOS — swallowed by the menu before the renderer sees it — and the
// right-click menu all work).
//
// The chords follow VS Code (terminal.clipboard.contribution.ts): ⌘C/⌘V on
// macOS, Ctrl+Shift+C/V elsewhere, plus plain Ctrl+C as copy ONLY when text is
// selected — the "intelligent Ctrl-C" of Windows Terminal and Tabby. With no
// selection Ctrl+C stays SIGINT, so interrupting a process never breaks.

export type TerminalClipboardIntent = 'copy' | 'paste' | null

export function terminalClipboardIntent(
  event: KeyboardEvent,
  { hasSelection, isMac }: { hasSelection: boolean; isMac: boolean }
): TerminalClipboardIntent {
  if (event.type !== 'keydown' || event.altKey) {
    return null
  }

  const key = event.key.toLowerCase()

  if (isMac) {
    if (!event.metaKey || event.ctrlKey || event.shiftKey) {
      return null
    }

    // ⌘C with nothing selected falls through to the shell (⌘ isn't a terminal
    // modifier, so it's a no-op there rather than a lost keystroke).
    return key === 'c' ? (hasSelection ? 'copy' : null) : key === 'v' ? 'paste' : null
  }

  if (!event.ctrlKey || event.metaKey) {
    return null
  }

  if (event.shiftKey) {
    return key === 'c' ? (hasSelection ? 'copy' : null) : key === 'v' ? 'paste' : null
  }

  // Bare Ctrl+C: copy only when there's a selection to copy, else SIGINT.
  return key === 'c' && hasSelection ? 'copy' : null
}

// Track `.xterm-helper-textarea` elements currently inside an IME composition.
// While composing, xterm's CompositionHelper relies on `textarea.value` holding
// only the active composition text starting at `_compositionPosition.start`.
// Mirroring (or clearing) terminal selections into the textarea mid-composition
// shifts that offset or wipes the in-flight CJK input completely.
const composingTextareas = new WeakSet<HTMLTextAreaElement>()

export function isTerminalComposing(host: HTMLElement): boolean {
  const textarea = host.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')

  return Boolean(textarea && composingTextareas.has(textarea))
}

// Guard xterm's helper textarea against mirrored selection text interfering
// with CJK IME composition:
//   1. Capture-phase `compositionstart` on `host` runs BEFORE xterm's target-phase
//      listener on `.xterm-helper-textarea`, clearing any mirrored selection so
//      xterm's `_compositionPosition.start` is always `0`.
//   2. Bubble-phase `compositionend` defers unmarking by one macrotask (after
//      xterm's own `setTimeout(..., 0)` finalization reads `textarea.value`).
//   3. `focusout` clears the flag if focus leaves mid-composition without an end event.
export function observeTerminalComposition(host: HTMLElement): () => void {
  let endTimer = 0
  let activeTextarea: HTMLTextAreaElement | null = null

  const getTextarea = () => host.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')

  const clearEndTimer = () => {
    if (endTimer) {
      window.clearTimeout(endTimer)
      endTimer = 0
    }
  }

  const onCompositionStart = (event: CompositionEvent) => {
    const textarea = getTextarea()

    if (!textarea || event.target !== textarea) {
      return
    }

    clearEndTimer()
    activeTextarea = textarea
    composingTextareas.add(textarea)

    if (textarea.value) {
      textarea.value = ''
    }
  }

  const onCompositionEnd = (event: CompositionEvent) => {
    const textarea = getTextarea()

    if (!textarea || event.target !== textarea) {
      return
    }

    clearEndTimer()
    endTimer = window.setTimeout(() => {
      endTimer = 0
      composingTextareas.delete(textarea)

      if (activeTextarea === textarea) {
        activeTextarea = null
      }
    }, 0)
  }

  const onFocusOut = (event: FocusEvent) => {
    const textarea = getTextarea()

    if (!textarea || event.target !== textarea) {
      return
    }

    clearEndTimer()
    composingTextareas.delete(textarea)

    if (activeTextarea === textarea) {
      activeTextarea = null
    }
  }

  host.addEventListener('compositionstart', onCompositionStart, { capture: true })
  host.addEventListener('compositionend', onCompositionEnd)
  host.addEventListener('focusout', onFocusOut)

  return () => {
    clearEndTimer()
    host.removeEventListener('compositionstart', onCompositionStart, { capture: true })
    host.removeEventListener('compositionend', onCompositionEnd)
    host.removeEventListener('focusout', onFocusOut)

    const textarea = activeTextarea ?? getTextarea()

    if (textarea) {
      composingTextareas.delete(textarea)
    }

    activeTextarea = null
  }
}

// Hand the terminal's selection to the OS by mirroring it into xterm's hidden
// helper textarea (the same trick xterm uses for Linux middle-click paste,
// CoreBrowserTerminal.ts:531). Without it `webContents.copy()` — what the Edit
// menu, ⌘C, and the right-click Copy item all call — finds no DOM selection and
// copies nothing.
//
// `textarea.select()` replaces the document's live range. Only claim it while
// the terminal owns focus AND nothing outside the terminal is highlighted —
// otherwise a leftover terminal scrap wins ⌘C over text the user just
// selected in chat. The terminal's own ⌘C key handler still copies via
// writeClipboardText when focus is on the canvas path.
export function mirrorSelection(host: HTMLElement, text: string) {
  const textarea = host.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')

  if (!textarea || composingTextareas.has(textarea)) {
    return
  }

  if (!text) {
    textarea.value = ''

    return
  }

  textarea.value = text

  if (!host.contains(document.activeElement)) {
    return
  }

  const live = window.getSelection()

  const foreign = live && !live.isCollapsed && live.anchorNode != null && !host.contains(live.anchorNode)

  if (foreign) {
    return
  }

  textarea.select()
}
