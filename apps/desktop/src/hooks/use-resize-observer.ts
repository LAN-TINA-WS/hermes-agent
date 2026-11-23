import { type RefObject, useLayoutEffect, useRef } from 'react'

/**
 * Observe element resizes. The callback receives the ResizeObserver entries
 * (empty only in non-RO environments) so callers can read the observed size
 * off the entry instead of forcing a fresh layout read.
 *
 * The initial measurement rides the observer's spec-guaranteed first delivery
 * (same frame, after layout, before paint) instead of a synchronous call from
 * the layout effect. A sync call here runs while the commit's layout is still
 * dirty, so any size read in the callback forces a full reflow — and with many
 * instances mounting at once (every user bubble on a session switch), the
 * interleaved read→write→read pattern cascades into seconds of layout thrash.
 * Inside RO timing, layout is already clean and the same reads are ~free.
 *
 * ONE observer is shared by every caller. A private `new ResizeObserver` per
 * hook instance means the browser delivers one callback PER CONSUMER when a
 * common ancestor resizes, and each of those is a separate trip through the
 * observer machinery. A single shared observer batches the same work into one
 * delivery carrying many entries.
 */

type Handler = (entries: readonly ResizeObserverEntry[]) => void
type ObservedTarget = Element | null | RefObject<Element | null>

/** Live target → handler routing for the shared observer. */
const handlers = new WeakMap<Element, Set<Handler>>()
/** Latest ResizeObserverEntry seen per observed element (for co-observers). */
const lastEntries = new WeakMap<Element, ResizeObserverEntry>()

let shared: null | ResizeObserver = null

function sharedObserver(): null | ResizeObserver {
  if (typeof ResizeObserver === 'undefined') {
    return null
  }

  if (shared && !(shared instanceof ResizeObserver)) {
    shared = null
  }

  if (!shared) {
    shared = new ResizeObserver(entries => {
      // Group this delivery's entries by handler so a caller observing several
      // elements is still invoked once, with all of its entries — the same
      // contract a private observer gave it.
      const byHandler = new Map<Handler, ResizeObserverEntry[]>()

      for (const entry of entries) {
        lastEntries.set(entry.target, entry)
        const targets = handlers.get(entry.target)

        if (!targets) {
          continue
        }

        for (const handler of targets) {
          const list = byHandler.get(handler)

          if (list) {
            list.push(entry)
          } else {
            byHandler.set(handler, [entry])
          }
        }
      }

      for (const [handler, group] of byHandler) {
        handler(group)
      }
    })
  }

  return shared
}

function resolveElement(target: ObservedTarget): Element | null {
  if (!target) {
    return null
  }

  return 'current' in target ? target.current : target
}

function sameElements(a: readonly Element[], b: readonly Element[]): boolean {
  if (a.length !== b.length) {
    return false
  }

  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false
    }
  }

  return true
}

export function useResizeObserver(
  onResize: (entries: readonly ResizeObserverEntry[]) => void,
  ...refs: readonly ObservedTarget[]
) {
  const activeRef = useRef<{ elements: Element[]; handler: Handler | null; raf: number }>({
    elements: [],
    handler: null,
    raf: 0
  })

  // eslint-disable-next-line react-hooks/exhaustive-deps -- diffs resolved elements so conditional mounts are picked up without churning unchanged targets
  useLayoutEffect(() => {
    const observer = sharedObserver()
    const nextElements: Element[] = []

    for (const ref of refs) {
      const el = resolveElement(ref)

      if (el && !nextElements.includes(el)) {
        nextElements.push(el)
      }
    }

    if (!observer) {
      if (activeRef.current.handler !== onResize || !sameElements(activeRef.current.elements, nextElements)) {
        activeRef.current.handler = onResize
        activeRef.current.elements = nextElements
        onResize([])
      }

      return
    }

    if (activeRef.current.handler === onResize && sameElements(activeRef.current.elements, nextElements)) {
      return
    }

    // Tear down prior registrations for this hook instance.
    if (activeRef.current.raf) {
      cancelAnimationFrame(activeRef.current.raf)
      activeRef.current.raf = 0
    }

    if (activeRef.current.handler) {
      for (const element of activeRef.current.elements) {
        const set = handlers.get(element)

        if (!set) {
          continue
        }

        set.delete(activeRef.current.handler)

        if (set.size === 0) {
          handlers.delete(element)
          lastEntries.delete(element)
          observer.unobserve(element)
        }
      }
    }

    activeRef.current.handler = onResize
    activeRef.current.elements = nextElements

    if (nextElements.length === 0) {
      return
    }

    const coObservedEntries: ResizeObserverEntry[] = []

    for (const element of nextElements) {
      const existing = handlers.get(element)

      if (existing) {
        existing.add(onResize)
        const cached = lastEntries.get(element)

        if (cached) {
          coObservedEntries.push(cached)
        }
      } else {
        handlers.set(element, new Set([onResize]))
        // Only the first handler for an element needs to register it; the
        // observer fires once per element regardless of how many care.
        observer.observe(element)
      }
    }

    // Co-observers joining an already-observed element do not trigger a native
    // ResizeObserver initial delivery if the element already fired; deliver its
    // latest observed entry on the next animation frame.
    if (coObservedEntries.length > 0) {
      activeRef.current.raf = requestAnimationFrame(() => {
        activeRef.current.raf = 0

        if (activeRef.current.handler === onResize) {
          onResize(coObservedEntries)
        }
      })
    }
  })

  useLayoutEffect(() => {
    const state = activeRef.current

    return () => {
      if (state.raf) {
        cancelAnimationFrame(state.raf)
        state.raf = 0
      }

      const observer = sharedObserver()

      if (observer && state.handler) {
        for (const element of state.elements) {
          const set = handlers.get(element)

          if (!set) {
            continue
          }

          set.delete(state.handler)

          if (set.size === 0) {
            handlers.delete(element)
            lastEntries.delete(element)
            observer.unobserve(element)
          }
        }
      }

      state.elements = []
      state.handler = null
    }
  }, [])
}
