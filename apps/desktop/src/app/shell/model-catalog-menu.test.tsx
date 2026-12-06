import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent } from '@/components/ui/dropdown-menu'
import {
  $modelVisibilityOpen,
  $visibleModels,
  modelVisibilityKey,
  setModelVisibilityOpen,
  setVisibleModels
} from '@/store/model-visibility'

import { ModelCatalogMenu, type ModelMenuController } from './model-catalog-menu'

// Radix calls these on open; jsdom doesn't implement them.
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.releasePointerCapture = vi.fn()
})

const getGlobalModelOptions = vi.fn()

vi.mock('@/hermes', () => ({
  getGlobalModelOptions: (...args: unknown[]) => getGlobalModelOptions(...args),
  setApiRequestProfile: vi.fn()
}))

beforeEach(() => {
  $visibleModels.set(null)
  setModelVisibilityOpen(false)
  getGlobalModelOptions.mockResolvedValue({
    providers: [{ models: ['gemini-3.1-pro', 'gemini-2.5-flash'], name: 'Google', slug: 'google' }]
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

// A minimal controller — these tests are about the CATALOG's own behaviour
// (what it lists, what it offers), not about what any host does with a pick.
function renderMenu(overrides: Partial<ModelMenuController> = {}) {
  const applyPreset = vi.fn()
  const select = vi.fn()

  const controller: ModelMenuController = {
    applyPreset,
    current: { effort: '', fast: false, model: '', provider: '' },
    presetFor: () => ({}),
    select,
    setOptions: vi.fn(),
    ...overrides
  }

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  render(
    <QueryClientProvider client={client}>
      <DropdownMenu open>
        <DropdownMenuContent>
          <ModelCatalogMenu controller={controller} />
        </DropdownMenuContent>
      </DropdownMenu>
    </QueryClientProvider>
  )

  return { applyPreset: controller.applyPreset, select: controller.select }
}

// Curation is ONE global preference, so it belongs to the catalog rather than
// to whichever surface mounted it. If a host had to opt in, the composer and
// the kanban board would end up disagreeing about what "my models" means —
// which is exactly the drift extracting this component was meant to prevent.
describe('the catalog owns model curation', () => {
  it('honours the stored Edit Models shortlist', async () => {
    setVisibleModels(new Set([modelVisibilityKey('google', 'gemini-2.5-flash')]))

    renderMenu()

    await screen.findByText(/Gemini 2\.5 Flash/i)
    expect(screen.queryByText(/Gemini 3\.1 Pro/i)).toBeNull()
  })

  it('still finds a hidden model by search — curation narrows the default view, not the catalog', async () => {
    setVisibleModels(new Set([modelVisibilityKey('google', 'gemini-2.5-flash')]))

    renderMenu()
    await screen.findByText(/Gemini 2\.5 Flash/i)

    const input = screen.getByRole('textbox', { name: 'Search models' })

    fireEvent.change(input, { target: { value: 'gemini-3.1' } })

    await vi.waitFor(() => {
      expect(screen.queryByText(/Gemini 3\.1 Pro/i)).not.toBeNull()
    })
  })

  it('offers Edit Models without the host wiring it up', async () => {
    renderMenu()
    await screen.findByText(/Gemini 3\.1 Pro/i)

    fireEvent.click(screen.getByText('Edit Models…'))

    expect($modelVisibilityOpen.get()).toBe(true)
  })

  it('re-invokes select when clicking an already-current model row so pill/backend desyncs can be force-synced', async () => {
    const { applyPreset, select } = renderMenu({
      current: { effort: 'max', fast: false, model: 'gemini-3.1-pro', provider: 'google' }
    })

    const activeRow = await screen.findByText(/Gemini 3\.1 Pro/i)
    fireEvent.click(activeRow)

    await vi.waitFor(() => {
      expect(select).toHaveBeenCalledWith('gemini-3.1-pro', 'google')
    })
    // Preserves active live effort ('max') instead of resetting to default when no saved preset overrides it.
    expect(applyPreset).toHaveBeenCalledWith(
      { effort: 'max', fast: undefined },
      { model: 'gemini-3.1-pro', provider: 'google' }
    )
  })

  it('skips applyPreset when controller.select returns false (e.g. confirm_required)', async () => {
    const { applyPreset, select } = renderMenu({
      current: { effort: 'medium', fast: false, model: 'gemini-2.5-flash', provider: 'google' },
      select: vi.fn(async () => false)
    })

    const targetRow = await screen.findByText(/Gemini 3\.1 Pro/i)
    fireEvent.click(targetRow)

    await vi.waitFor(() => {
      expect(select).toHaveBeenCalledWith('gemini-3.1-pro', 'google')
    })
    expect(applyPreset).not.toHaveBeenCalled()
  })
})
