import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as MotionModule from '@/lib/motion'

vi.mock('@/lib/motion', async importOriginal => {
  const actual = await importOriginal<typeof MotionModule>()

  return {
    ...actual,
    getMotionScale: () => 1,
    motionMs: (baseMs: number) => baseMs
  }
})

import { registry } from '@/contrib/registry'

import { group, split } from '../model'
import { $collapsedTreeSides, declareDefaultTree, setTreeSideCollapsed } from '../store'

import { TreeSplit } from './tree-split'

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', TestResizeObserver)
  vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (value: string) => value })
  Element.prototype.hasPointerCapture ??= () => false
  Element.prototype.setPointerCapture ??= () => undefined
  Element.prototype.releasePointerCapture ??= () => undefined
  HTMLElement.prototype.scrollIntoView ??= () => undefined
})

const disposers: (() => void)[] = []

beforeEach(() => {
  window.localStorage.clear()
  $collapsedTreeSides.set(new Set())

  for (const [id, data] of [
    ['sessions', { placement: 'left', width: '240px' }],
    ['workspace', { placement: 'main', uncloseable: true }],
    ['files', { placement: 'right', width: '280px' }]
  ] as const) {
    disposers.push(registry.register({ area: 'panes', data, id, render: () => null, title: id }))
  }
})

afterEach(() => {
  cleanup()
  $collapsedTreeSides.set(new Set())
  disposers.splice(0).forEach(dispose => dispose())
  vi.restoreAllMocks()
})

describe('TreeSplit side collapse flex normalization', () => {
  it('keeps main flex-grow at 1 while the right sidebar animates closed', () => {
    const rootNode = split(
      'row',
      [
        group(['sessions'], { active: 'sessions', id: 'grp-left' }),
        group(['workspace'], { active: 'workspace', id: 'grp-main' }),
        group(['files'], { active: 'files', id: 'grp-right' })
      ],
      [0.85, 3, 1.6]
    )

    declareDefaultTree(rootNode)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset?.splitChildId

      if (id === 'grp-left') {
        return { bottom: 800, height: 800, left: 0, right: 240, top: 0, width: 240, x: 0, y: 0, toJSON: () => ({}) }
      }

      if (id === 'grp-main') {
        return { bottom: 800, height: 800, left: 240, right: 1200, top: 0, width: 960, x: 240, y: 0, toJSON: () => ({}) }
      }

      if (id === 'grp-right') {
        return { bottom: 800, height: 800, left: 1200, right: 1480, top: 0, width: 280, x: 1200, y: 0, toJSON: () => ({}) }
      }

      return { bottom: 800, height: 800, left: 0, right: 1480, top: 0, width: 1480, x: 0, y: 0, toJSON: () => ({}) }
    })

    const { container } = render(<TreeSplit node={rootNode} root rootRow />)

    const mainBefore = container.querySelector<HTMLElement>('[data-split-child-id="grp-main"]')!
    expect(mainBefore.style.flexGrow).toBe('1')

    act(() => {
      setTreeSideCollapsed('right', true)
    })

    const mainDuringClose = container.querySelector<HTMLElement>('[data-split-child-id="grp-main"]')!
    const rightDuringClose = container.querySelector<HTMLElement>('[data-split-child-id="grp-right"]')!

    // Right sidebar must be animating closed (`flex: 0 0 ...`) while main keeps full
    // `flex-grow: 1` so the row sums to 100% and never pulls the collapsing sidebar inward.
    expect(rightDuringClose.dataset.paneAnim).toBe('row')
    expect(rightDuringClose.style.flexGrow).toBe('0')
    expect(mainDuringClose.style.flexGrow).toBe('1')
  })
})
