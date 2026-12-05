import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const STORAGE_KEY = 'hermes.desktop.keybinds'

function readPersisted(): Record<string, string[]> | null {
  const raw = window.localStorage.getItem(STORAGE_KEY)

  return raw === null ? null : (JSON.parse(raw) as Record<string, string[]>)
}

async function bootSession() {
  const [{ createPluginContext }, { KEYBINDS_AREA }, keybinds] = await Promise.all([
    import('@/contrib/plugin'),
    import('@/lib/keybinds/actions'),
    import('@/store/keybinds')
  ])

  const registerKanbanNewTask = () => {
    const ctx = createPluginContext('kanban')

    return ctx.register({
      id: 'new-task',
      area: KEYBINDS_AREA,
      data: {
        id: 'kanban.newTask',
        category: 'view',
        defaults: ['mod+alt+n'],
        label: 'Kanban: New task',
        run: () => undefined
      }
    })
  }

  return { keybinds, registerKanbanNewTask }
}

describe('keybinds persistence for late-registered plugin actions (R2-10)', () => {
  const disposers: Array<() => void> = []

  beforeEach(() => {
    window.localStorage.clear()
    vi.resetModules()
  })

  afterEach(() => {
    while (disposers.length) {
      disposers.pop()?.()
    }
  })

  it('preserves saved overrides across startup, unrelated edits before/after late registration, and reloads', async () => {
    // Boot 1: user saves a custom binding for a late-registered plugin action.
    const boot1 = await bootSession()
    disposers.push(boot1.registerKanbanNewTask())
    boot1.keybinds.setBinding('kanban.newTask', ['mod+alt+k'])

    expect(boot1.keybinds.bindingsFor('kanban.newTask')).toEqual(['mod+alt+k'])
    expect(readPersisted()).toEqual({ 'kanban.newTask': ['mod+alt+k'] })

    // Boot 2: fresh module load before Kanban registers.
    while (disposers.length) {
      disposers.pop()?.()
    }

    vi.resetModules()
    const boot2 = await bootSession()

    // Startup must NOT wipe stored overrides for not-yet-registered actions.
    expect(readPersisted()).toEqual({ 'kanban.newTask': ['mod+alt+k'] })

    // Editing an unrelated keybind BEFORE Kanban registers must preserve it too.
    boot2.keybinds.setBinding('view.toggleSidebar', ['mod+shift+b'])
    expect(readPersisted()).toEqual({
      'kanban.newTask': ['mod+alt+k'],
      'view.toggleSidebar': ['mod+shift+b']
    })

    // Kanban registers late; live lookup & combo index both resolve the saved override.
    disposers.push(boot2.registerKanbanNewTask())
    expect(boot2.keybinds.bindingsFor('kanban.newTask')).toEqual(['mod+alt+k'])
    expect(boot2.keybinds.$comboIndex.get().get('mod+alt+k')).toBe('kanban.newTask')

    // Editing another unrelated keybind AFTER Kanban registers must NOT overwrite
    // `kanban.newTask` with `[]`.
    boot2.keybinds.setBinding('view.toggleReview', ['mod+shift+g'])
    expect(boot2.keybinds.bindingsFor('kanban.newTask')).toEqual(['mod+alt+k'])
    expect(readPersisted()).toEqual({
      'kanban.newTask': ['mod+alt+k'],
      'view.toggleReview': ['mod+shift+g'],
      'view.toggleSidebar': ['mod+shift+b']
    })

    // Boot 3: fresh restart + late registration still restores `mod+alt+k`.
    while (disposers.length) {
      disposers.pop()?.()
    }

    vi.resetModules()
    const boot3 = await bootSession()
    disposers.push(boot3.registerKanbanNewTask())

    expect(boot3.keybinds.bindingsFor('kanban.newTask')).toEqual(['mod+alt+k'])
    expect(boot3.keybinds.$comboIndex.get().get('mod+alt+k')).toBe('kanban.newTask')
  })

  it('still allows explicitly clearing a late-registered keybind to [] and persists that across reloads', async () => {
    const boot1 = await bootSession()
    disposers.push(boot1.registerKanbanNewTask())

    boot1.keybinds.setBinding('kanban.newTask', [])
    expect(boot1.keybinds.bindingsFor('kanban.newTask')).toEqual([])
    expect(readPersisted()).toEqual({ 'kanban.newTask': [] })

    // Unrelated edit keeps the explicit [] override.
    boot1.keybinds.setBinding('view.toggleSidebar', ['mod+shift+b'])
    expect(readPersisted()).toEqual({
      'kanban.newTask': [],
      'view.toggleSidebar': ['mod+shift+b']
    })

    while (disposers.length) {
      disposers.pop()?.()
    }

    vi.resetModules()
    const boot2 = await bootSession()
    disposers.push(boot2.registerKanbanNewTask())

    expect(boot2.keybinds.bindingsFor('kanban.newTask')).toEqual([])
    expect(boot2.keybinds.$comboIndex.get().get('mod+alt+n')).toBeUndefined()
  })

  it('clears overrides cleanly on resetBinding and resetAllBindings (even before late registration)', async () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ 'kanban.newTask': ['mod+alt+k'] }))

    const boot1 = await bootSession()
    const dispose = boot1.registerKanbanNewTask()
    disposers.push(dispose)

    boot1.keybinds.resetBinding('kanban.newTask')
    expect(boot1.keybinds.bindingsFor('kanban.newTask')).toEqual(['mod+alt+n'])
    expect(readPersisted()).toEqual({})

    // Unloading Kanban and editing another binding must not resurrect the old override.
    dispose()
    boot1.keybinds.setBinding('view.toggleSidebar', ['mod+shift+b'])
    expect(readPersisted()).toEqual({ 'view.toggleSidebar': ['mod+shift+b'] })

    // resetAllBindings before a plugin registers also clears its stored override.
    vi.resetModules()
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ 'kanban.newTask': ['mod+alt+k'] }))
    const boot2 = await bootSession()
    boot2.keybinds.resetAllBindings()
    expect(readPersisted()).toEqual({})

    disposers.push(boot2.registerKanbanNewTask())
    expect(boot2.keybinds.bindingsFor('kanban.newTask')).toEqual(['mod+alt+n'])
  })
})
