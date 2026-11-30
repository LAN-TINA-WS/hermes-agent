import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { beginLayoutTransition, endLayoutTransition, isLayoutTransitioning } from '@/components/pane-shell/geometry'
import { $collapsedTreeSides, $hiddenTreePanes } from '@/components/pane-shell/tree/store'
import { $paneStates } from '@/store/panes'

import { $terminalTakeover } from '../store'

import { PersistentTerminal, TerminalSlot } from './persistent'

vi.mock('./terminals', () => ({
  ensureTerminal: vi.fn()
}))

vi.mock('./workspace', () => ({
  TerminalWorkspace: () => <div data-testid="terminal-workspace" />
}))

let resizeObserverCallback: ResizeObserverCallback | null = null
let mutationObserverCallback: MutationCallback | null = null
let mutationObserveCalls: Array<{ options?: MutationObserverInit; target: Node }> = []
let root: Root | null = null
let container: HTMLDivElement | null = null
let windowStateCallback: ((payload: { isMinimized?: boolean; isVisible?: boolean }) => void) | null = null

function render(ui: ReactNode) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)

  act(() => {
    root!.render(ui)
  })
}

function cleanup() {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }

  container?.remove()
  root = null
  container = null
}

function setVisibility(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' })
}

function installWindowStateBridge() {
  windowStateCallback = null
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: {
      onWindowStateChanged: vi.fn((callback: typeof windowStateCallback) => {
        windowStateCallback = callback

        return () => {
          if (windowStateCallback === callback) {
            windowStateCallback = null
          }
        }
      })
    }
  })
}

function rect(top: number, left: number, width: number, height: number): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
    x: left,
    y: top,
    toJSON: () => ({})
  } as DOMRect
}

function installRaf() {
  let nextId = 1
  const frames = new Map<number, FrameRequestCallback>()

  const request = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++
    frames.set(id, callback)

    return id
  })

  const cancel = vi.fn((id: number) => {
    frames.delete(id)
  })

  Object.defineProperty(window, 'requestAnimationFrame', { configurable: true, value: request })
  Object.defineProperty(window, 'cancelAnimationFrame', { configurable: true, value: cancel })

  return {
    cancel,
    pending: () => frames.size,
    request,
    runNext: () => {
      const next = frames.entries().next().value

      if (!next) {
        throw new Error('No pending RAF')
      }

      const [id, callback] = next
      frames.delete(id)
      callback(0)
    }
  }
}

function Harness() {
  return (
    <>
      <TerminalSlot className="slot" />
      <PersistentTerminal onAddSelectionToChat={() => undefined} />
    </>
  )
}

describe('PersistentTerminal rect tracking', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    setVisibility(false)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    installWindowStateBridge()
    resizeObserverCallback = null
    mutationObserverCallback = null
    mutationObserveCalls = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeObserverCallback = callback
        }

        disconnect = vi.fn()
        observe = vi.fn()
        unobserve = vi.fn()
      } as unknown as typeof ResizeObserver
    )
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(callback: MutationCallback) {
          mutationObserverCallback = callback
        }

        disconnect = vi.fn()
        observe = vi.fn((target: Node, options?: MutationObserverInit) => {
          mutationObserveCalls.push({ options, target })
        })
        takeRecords = vi.fn(() => [])
      } as unknown as typeof MutationObserver
    )
  })

  afterEach(() => {
    cleanup()
    while (isLayoutTransitioning()) {
      endLayoutTransition()
    }
    $collapsedTreeSides.set(new Set())
    $hiddenTreePanes.set(new Set())
    $terminalTakeover.set(false)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setVisibility(false)
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('settles after rect changes instead of polling forever', () => {
    const raf = installRaf()
    let currentRect = rect(10, 20, 200, 100)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => currentRect)

    render(<Harness />)

    expect(raf.request).toHaveBeenCalledTimes(1)

    act(() => {
      raf.runNext()
    })

    expect(raf.request).toHaveBeenCalledTimes(1)
    expect(raf.pending()).toBe(0)

    currentRect = rect(12, 24, 220, 120)
    act(() => {
      resizeObserverCallback?.([], {} as ResizeObserver)
    })

    expect(raf.request).toHaveBeenCalledTimes(2)

    act(() => {
      raf.runNext()
    })

    expect(raf.request).toHaveBeenCalledTimes(3)

    act(() => {
      raf.runNext()
    })

    expect(raf.request).toHaveBeenCalledTimes(3)
    expect(raf.pending()).toBe(0)
  })

  it('remeasures when layout moves the slot without resizing it', () => {
    const raf = installRaf()
    let currentRect = rect(10, 20, 200, 100)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => currentRect)

    render(<Harness />)

    expect(mutationObserveCalls.length).toBeGreaterThan(0)
    expect(mutationObserveCalls.every(call => call.options?.subtree === false)).toBe(true)

    act(() => {
      raf.runNext()
    })

    const overlay = container!.lastElementChild as HTMLElement
    expect(overlay.style.top).toBe('10px')
    expect(overlay.style.left).toBe('20px')
    expect(raf.pending()).toBe(0)

    currentRect = rect(32, 48, 200, 100)
    act(() => {
      mutationObserverCallback?.([], {} as MutationObserver)
    })

    expect(raf.request).toHaveBeenCalledTimes(2)

    act(() => {
      raf.runNext()
    })

    expect(overlay.style.top).toBe('32px')
    expect(overlay.style.left).toBe('48px')

    act(() => {
      raf.runNext()
    })

    expect(raf.pending()).toBe(0)
  })

  it('remeasures from an explicit pane-layout state change', () => {
    const raf = installRaf()
    const before = $paneStates.get()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(10, 20, 200, 100))

    render(<Harness />)
    raf.runNext()
    expect(raf.pending()).toBe(0)

    act(() => {
      $paneStates.set({ ...before, __terminal_rect_test__: { open: true } })
    })

    expect(raf.pending()).toBe(1)

    act(() => {
      raf.runNext()
      $paneStates.set(before)
    })
  })

  it('does not schedule rect RAFs while the Electron window is paused, then resumes when visible', () => {
    const raf = installRaf()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(10, 20, 200, 100))

    render(<Harness />)

    expect(raf.request).toHaveBeenCalledTimes(1)

    act(() => {
      windowStateCallback?.({ isMinimized: true, isVisible: false })
    })

    expect(raf.cancel).toHaveBeenCalledTimes(1)
    expect(raf.pending()).toBe(0)

    act(() => {
      resizeObserverCallback?.([], {} as ResizeObserver)
    })

    expect(raf.request).toHaveBeenCalledTimes(1)

    act(() => {
      windowStateCallback?.({ isMinimized: false, isVisible: true })
    })

    expect(raf.request).toHaveBeenCalledTimes(2)
  })

  it('suspends while unfocused and cancels every callback on unmount', () => {
    const raf = installRaf()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(10, 20, 200, 100))

    render(<Harness />)
    expect(raf.pending()).toBe(1)

    act(() => window.dispatchEvent(new Event('blur')))
    expect(raf.pending()).toBe(0)

    act(() => window.dispatchEvent(new Event('focus')))
    expect(raf.pending()).toBe(1)

    cleanup()
    expect(raf.pending()).toBe(0)

    act(() => {
      window.dispatchEvent(new Event('focus'))
      resizeObserverCallback?.([], {} as ResizeObserver)
      mutationObserverCallback?.([], {} as MutationObserver)
    })
    expect(raf.pending()).toBe(0)
  })

  it('does not schedule an initial frame when mounted while unfocused', () => {
    const raf = installRaf()
    vi.mocked(document.hasFocus).mockReturnValue(false)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(10, 20, 200, 100))

    render(<Harness />)

    expect(raf.request).not.toHaveBeenCalled()

    act(() => window.dispatchEvent(new Event('focus')))

    expect(raf.pending()).toBe(1)
  })

  it('tracks, clips, fades, and hides in lockstep during right-sidebar pull-collapse without unmounting the terminal', () => {
    const raf = installRaf()
    $terminalTakeover.set(true)

    let wrapperRect = rect(36, 720, 280, 560)
    let slotRect = rect(68, 720, 240, 480)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-split-child-id')) {
        return wrapperRect
      }

      if (this.hasAttribute('data-terminal-slot')) {
        return slotRect
      }

      return rect(0, 0, 1000, 768)
    })

    render(
      <>
        <div
          data-split-child-id="spl-right"
          style={{ display: 'flex', opacity: '1', overflow: 'hidden', pointerEvents: 'auto' }}
        >
          <div data-tree-group="grp-terminal" style={{ overflow: 'hidden' }}>
            <div data-pane-id="terminal">
              <TerminalSlot className="slot" />
            </div>
          </div>
        </div>
        <PersistentTerminal onAddSelectionToChat={() => undefined} />
      </>
    )

    const wrapper = container!.querySelector<HTMLElement>('[data-split-child-id="spl-right"]')!
    const overlay = container!.querySelector<HTMLElement>('[data-persistent-terminal]')!

    // Confirm MutationObserver never walks up to document.body / documentElement or enables subtree.
    expect(mutationObserveCalls.every(call => call.target !== document.body && call.target !== document.documentElement)).toBe(true)
    expect(mutationObserveCalls.every(call => call.options?.subtree === false && call.options?.childList === false)).toBe(true)

    // Initial settle at rest: visible, unclipped, workspace mounted.
    act(() => raf.runNext())
    expect(raf.pending()).toBe(0)
    expect(overlay.style.left).toBe('720px')
    expect(overlay.style.width).toBe('240px')
    expect(overlay.style.clipPath).toBe('')
    expect(overlay.style.visibility).toBe('visible')
    expect(overlay.getAttribute('aria-hidden')).toBe('false')
    expect(container!.querySelector('[data-testid="terminal-workspace"]')).not.toBeNull()

    // Begin right-sidebar pull-collapse: wrapper locks inner width via --pane-anim-size
    // (so ResizeObserver on the slot NEVER fires), fades opacity, disables pointer-events.
    wrapper.setAttribute('data-pane-anim', 'row')
    wrapper.style.pointerEvents = 'none'
    act(() => {
      beginLayoutTransition()
    })
    expect(raf.pending()).toBe(1)

    // Frame 1 (pre-movement warmup frame — double-rAF hasn't started CSS transition yet):
    // must keep rAF alive while layout is transitioning instead of stopping early.
    act(() => raf.runNext())
    expect(overlay.style.pointerEvents).toBe('none')
    expect(raf.pending()).toBe(1)

    // Mid-collapse: wrapper shrinks to 140px at right edge (860..1000), opacity 0.45.
    // Slot stays locked at width 240px (860..1100) so xterm never reflows.
    wrapperRect = rect(36, 860, 140, 560)
    slotRect = rect(68, 860, 240, 480)
    wrapper.style.opacity = '0.45'
    act(() => raf.runNext())

    expect(overlay.style.left).toBe('860px')
    expect(overlay.style.width).toBe('240px')
    expect(overlay.style.clipPath).toBe('inset(0px 100px 0px 0px)')
    expect(overlay.style.opacity).toBe('0.45')
    expect(overlay.style.visibility).toBe('visible')
    expect(overlay.style.pointerEvents).toBe('none')
    expect(raf.pending()).toBe(1)

    // Collapsed to 0px BEFORE endLayoutTransition timeout fires:
    // overlay must ALREADY be hidden (never lingering over expanded chat).
    wrapperRect = rect(36, 1000, 0, 560)
    slotRect = rect(68, 1000, 240, 480)
    wrapper.style.opacity = '0'
    act(() => raf.runNext())

    expect(overlay.style.visibility).toBe('hidden')
    expect(overlay.style.opacity).toBe('0')
    expect(overlay.getAttribute('aria-hidden')).toBe('true')
    // VS Code parity: TerminalWorkspace stays mounted (PTY kept alive).
    expect(container!.querySelector('[data-testid="terminal-workspace"]')).not.toBeNull()

    // Settle timeout fires: wrapper flips to display:none and transition ends.
    wrapper.style.display = 'none'
    wrapper.removeAttribute('data-pane-anim')
    act(() => {
      endLayoutTransition()
    })

    // Drain settle frames and confirm loop stops completely (0 idle RAFs).
    while (raf.pending() > 0) {
      act(() => raf.runNext())
    }

    expect(overlay.style.visibility).toBe('hidden')
    expect(overlay.getAttribute('aria-hidden')).toBe('true')
    expect(overlay.style.width).toBe('240px')
    expect(overlay.style.height).toBe('480px')
    expect(container!.querySelector('[data-testid="terminal-workspace"]')).not.toBeNull()
  })

  it('tracks smooth right-sidebar push-expand from frame 1 without staying blank until transition end', () => {
    const raf = installRaf()
    $terminalTakeover.set(true)

    let wrapperRect = rect(0, 0, 0, 0)
    let slotRect = rect(0, 0, 0, 0)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-split-child-id')) {
        return wrapperRect
      }

      if (this.hasAttribute('data-terminal-slot')) {
        return slotRect
      }

      return rect(0, 0, 1000, 768)
    })

    render(
      <>
        <div data-split-child-id="spl-right" style={{ display: 'none', overflow: 'hidden' }}>
          <TerminalSlot className="slot" />
        </div>
        <PersistentTerminal onAddSelectionToChat={() => undefined} />
      </>
    )

    const wrapper = container!.querySelector<HTMLElement>('[data-split-child-id="spl-right"]')!
    const overlay = container!.querySelector<HTMLElement>('[data-persistent-terminal]')!

    // Boot while collapsed: hidden and TerminalWorkspace NOT prematurely mounted at 0x0.
    while (raf.pending() > 0) {
      act(() => raf.runNext())
    }
    expect(overlay.style.visibility).toBe('hidden')
    expect(container!.querySelector('[data-testid="terminal-workspace"]')).toBeNull()

    // Start open animation (`entering` phase): wrapper is 0px at right edge, opacity 0,
    // inner slot is already locked at 240x480.
    wrapper.style.display = 'flex'
    wrapper.style.opacity = '0'
    wrapper.setAttribute('data-pane-anim', 'row')
    wrapperRect = rect(36, 1000, 0, 560)
    slotRect = rect(68, 1000, 240, 480)
    act(() => {
      beginLayoutTransition()
    })

    // Two warmup frames while entering (no movement yet): stays hidden and keeps tracking.
    act(() => raf.runNext())
    expect(overlay.style.visibility).toBe('hidden')
    expect(raf.pending()).toBe(1)
    act(() => raf.runNext())
    expect(overlay.style.visibility).toBe('hidden')
    expect(raf.pending()).toBe(1)

    // Mid-open (`entering-active`): wrapper slid open to 120px (880..1000), opacity 0.6.
    // Overlay must be visibly sliding in IMMEDIATELY (not waiting for endLayoutTransition!).
    wrapperRect = rect(36, 880, 120, 560)
    slotRect = rect(68, 880, 240, 480)
    wrapper.style.opacity = '0.6'
    act(() => raf.runNext())

    expect(overlay.style.visibility).toBe('visible')
    expect(overlay.style.left).toBe('880px')
    expect(overlay.style.width).toBe('240px')
    expect(overlay.style.clipPath).toBe('inset(0px 120px 0px 0px)')
    expect(overlay.style.opacity).toBe('0.6')
    expect(overlay.getAttribute('aria-hidden')).toBe('false')
    expect(container!.querySelector('[data-testid="terminal-workspace"]')).not.toBeNull()

    // Finish open animation: full 280px width, opacity 1, clip cleared, RAFs stop.
    wrapperRect = rect(36, 720, 280, 560)
    slotRect = rect(68, 720, 240, 480)
    wrapper.style.opacity = '1'
    wrapper.removeAttribute('data-pane-anim')
    act(() => {
      endLayoutTransition()
    })

    while (raf.pending() > 0) {
      act(() => raf.runNext())
    }

    expect(overlay.style.left).toBe('720px')
    expect(overlay.style.width).toBe('240px')
    expect(overlay.style.clipPath).toBe('')
    expect(overlay.style.opacity).toBe('')
    expect(overlay.style.visibility).toBe('visible')
    expect(overlay.style.pointerEvents).toBe('auto')
  })

  it('clips a left-docked collapsing sidebar and ignores fractional-zoom zero-width ghosts', () => {
    const raf = installRaf()
    let wrapperRect = rect(36, 0, 280.4, 560)
    let slotRect = rect(68.2, 0.3, 240.1, 480.3)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-split-child-id')) {
        return wrapperRect
      }

      if (this.hasAttribute('data-terminal-slot')) {
        return slotRect
      }

      return rect(0, 0, 1000, 768)
    })

    render(
      <>
        <div data-split-child-id="spl-left" style={{ display: 'flex', overflow: 'hidden' }}>
          <TerminalSlot className="slot" />
        </div>
        <PersistentTerminal onAddSelectionToChat={() => undefined} />
      </>
    )

    const overlay = container!.querySelector<HTMLElement>('[data-persistent-terminal]')!

    // At rest with fractional coordinates: no spurious clip-path.
    act(() => raf.runNext())
    expect(overlay.style.visibility).toBe('visible')
    expect(overlay.style.clipPath).toBe('')

    // Left sidebar collapses to 140px while slot stays locked at 240px: clipped on the right edge.
    wrapperRect = rect(36, 0, 140.4, 560)
    act(() => {
      $collapsedTreeSides.set(new Set(['left']))
    })
    expect(raf.pending()).toBe(1)

    act(() => raf.runNext())
    expect(overlay.style.left).toBe('0px')
    expect(overlay.style.width).toBe('241px')
    expect(overlay.style.clipPath).toBe('inset(0px 101px 0px 0px)')

    // Fractional 0-width collapsed wrapper (e.g. 85% zoom) must hide cleanly without a 1px ghost.
    wrapperRect = rect(36, 0.4, 0, 560)
    act(() => {
      $hiddenTreePanes.set(new Set(['terminal']))
    })
    act(() => raf.runNext())
    expect(overlay.style.visibility).toBe('hidden')
    expect(overlay.getAttribute('aria-hidden')).toBe('true')
  })
})
