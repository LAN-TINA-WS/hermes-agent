import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ExpandableBlock } from './expandable-block'

// jsdom has no ResizeObserver and reports scrollHeight === 0, so the block
// never flips to `overflowing` on its own. Stub RO to fire immediately and
// force a tall scrollHeight on the scroller (parent of the observed content
// wrapper) so the toggle mounts.
class TestResizeObserver {
  private static targets = new Set<Element>()

  constructor(private readonly callback: ResizeObserverCallback) {}

  observe(target: Element) {
    TestResizeObserver.targets.add(target)
    const scroller = target.parentElement ?? target
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 120 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 400 })
    this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver)
  }

  unobserve(target: Element) {
    TestResizeObserver.targets.delete(target)
  }

  disconnect() {
    TestResizeObserver.targets.clear()
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ExpandableBlock', () => {
  it('lets horizontal scroll through and keeps the last line selectable', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    const { container } = render(
      <ExpandableBlock>
        <pre data-testid="content">{'const x = 1\n'.repeat(20)}</pre>
      </ExpandableBlock>
    )

    const inner = container.querySelector('.scrollbar-overlay')!
    const toggle = screen.getByRole('button', { name: /expand|collapse/i })
    const fade = toggle.parentElement!

    // Inner container allows horizontal scroll so wide code gets a scrollbar:
    // platform overlay (`scrollbar-overlay`), not the always-on classic gutter.
    expect(inner.className).toContain('overflow-x-auto')
    expect(inner.className).toContain('scrollbar-overlay')

    // The full-width fade is a pure cue: it spans the bottom edge but must not
    // intercept pointer events, so the scrollbar drag and text selection on the
    // last line pass through to the content underneath.
    expect(fade.className).toContain('pointer-events-none')
    expect(fade.className).toContain('inset-x-0')

    // Only the compact toggle is clickable, and it is pinned to the right edge
    // rather than spanning the full width (the old bug).
    expect(toggle.className).toContain('pointer-events-auto')
    expect(toggle.className).toContain('w-9')
    expect(toggle.className).not.toContain('inset-x-0')
  })

  it('still toggles expanded state when the compact control is clicked', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    render(
      <ExpandableBlock>
        <pre data-testid="content">{'line\n'.repeat(20)}</pre>
      </ExpandableBlock>
    )

    const toggle = screen.getByRole('button', { name: 'Expand' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(toggle)

    expect(screen.getByRole('button', { name: 'Collapse' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('observes the unclamped inner wrapper so streaming growth reveals the expand button', () => {
    const callbacks = new Set<ResizeObserverCallback>()
    const observedTargets: Element[] = []

    class StreamingObserver {
      constructor(private readonly callback: ResizeObserverCallback) {
        callbacks.add(callback)
      }

      observe(target: Element) {
        observedTargets.push(target)
        const scroller = target.parentElement!
        Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 120 })
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 120 })
        this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver)
      }

      unobserve() {}
      disconnect() {}
    }

    vi.stubGlobal('ResizeObserver', StreamingObserver)

    const { container } = render(
      <ExpandableBlock>
        <pre data-testid="content">short</pre>
      </ExpandableBlock>
    )

    const scroller = container.querySelector('.scrollbar-overlay')!
    const contentWrapper = container.querySelector('[data-testid="content"]')!.parentElement!
    expect(observedTargets).toContain(contentWrapper)
    expect(observedTargets).not.toContain(scroller)
    expect(screen.queryByRole('button', { name: 'Expand' })).toBeNull()

    // Simulate content growing past the clamped 120px outer box.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 240 })
    act(() => {
      for (const cb of callbacks) {
        cb([{ target: contentWrapper } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      }
    })

    expect(screen.getByRole('button', { name: 'Expand' })).toBeTruthy()
  })
})
