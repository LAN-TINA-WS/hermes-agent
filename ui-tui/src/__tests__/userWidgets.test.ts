import { EventEmitter } from 'events'
import type { FSWatcher } from 'fs'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getOverlayState, resetOverlayState } from '../app/overlayStore.js'
import { launchWidget } from '../sdk/host.js'
import { getWidgetApp } from '../sdk/registry.js'
import { createUserWidgetsWatcher, loadUserWidgets } from '../sdk/userWidgets.js'

const WIDGET = `
export default function register(sdk) {
  sdk.defineWidgetApp({
    id: 'test-user-widget',
    help: 'from disk',
    mode: 'ambient',
    init: arg => ({ arg }),
    reduce: state => state,
    render: ({ state, t }) => sdk.h(sdk.Text, { color: t.color.label }, state.arg)
  })
}
`

beforeEach(() => resetOverlayState())

describe('user widget loading', () => {
  it('missing directory is a clean no-op', async () => {
    const result = await loadUserWidgets(join(tmpdir(), 'definitely-missing-widgets-dir'))

    expect(result).toEqual({ added: [], errors: [], loaded: [], removed: [] })
  })

  it('loads .mjs from disk, registers, dispatches, and reports broken files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tui-widgets-'))

    await writeFile(join(dir, 'good.mjs'), WIDGET)
    await writeFile(join(dir, 'broken.mjs'), 'export default 42')
    await writeFile(join(dir, 'ignored.txt'), 'not a widget')

    const result = await loadUserWidgets(dir)

    expect(result.loaded).toEqual(['good.mjs'])
    expect(result.added).toEqual(['test-user-widget'])
    expect(result.errors).toMatchObject([{ file: 'broken.mjs' }])

    // Registered like any built-in: catalog metadata + launchable.
    expect(getWidgetApp('test-user-widget')).toMatchObject({ help: 'from disk', mode: 'ambient' })
    expect(launchWidget('test-user-widget', 'hi')).toBeNull()
    expect(getOverlayState().ambient).toMatchObject([{ appId: 'test-user-widget', state: { arg: 'hi' } }])
  })

  it('a deleted file unregisters its apps on the next scan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tui-widgets-'))
    const file = join(dir, 'gone.mjs')

    await writeFile(file, WIDGET.replace('test-user-widget', 'soon-gone'))
    await loadUserWidgets(dir)
    expect(getWidgetApp('soon-gone')).toBeDefined()

    await rm(file)
    const result = await loadUserWidgets(dir)

    expect(result.removed).toEqual(['soon-gone'])
    expect(getWidgetApp('soon-gone')).toBeUndefined()
  })
})

describe('createUserWidgetsWatcher error safety and filename filter (B-07)', () => {
  class FakeWatcher extends EventEmitter {
    closed = false
    listener: (eventType: string, filename: null | string) => void

    constructor(listener: (eventType: string, filename: null | string) => void) {
      super()
      this.listener = listener
    }

    close() {
      this.closed = true
    }

    unref() {
      return this
    }
  }

  it('attaches error listeners to both direct and parent watchers so Windows EPERM/ENOENT never throws', () => {
    const dir = join(tmpdir(), 'hermes-home-test', 'tui-widgets')
    const watchers = new Map<string, FakeWatcher>()

    const handleDirect = createUserWidgetsWatcher(
      dir,
      (target, listener) => {
        const w = new FakeWatcher(listener)
        watchers.set(target, w)

        return w as unknown as FSWatcher
      },
      vi.fn(async () => {})
    )

    const directWatcher = watchers.get(dir)!
    expect(directWatcher.listenerCount('error')).toBeGreaterThan(0)
    expect(() => directWatcher.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' }))).not.toThrow()
    handleDirect.close()

    watchers.clear()
    let dirExists = false

    const handleParent = createUserWidgetsWatcher(
      dir,
      (target, listener) => {
        if (target === dir && !dirExists) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        }

        const w = new FakeWatcher(listener)
        watchers.set(target, w)

        return w as unknown as FSWatcher
      },
      vi.fn(async () => {})
    )

    const parentWatcher = watchers.get(dirname(dir))!
    expect(parentWatcher.listenerCount('error')).toBeGreaterThan(0)
    expect(() => parentWatcher.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' }))).not.toThrow()
    handleParent.close()
  })

  it('filters parent directory events to basename(dir) so unrelated HERMES_HOME writes do not watch-storm', () => {
    const dir = join(tmpdir(), 'hermes-home-filter', 'tui-widgets')
    const parentDir = dirname(dir)
    let dirWatchAttempts = 0
    let dirExists = false
    let parentWatcher!: FakeWatcher
    const loadImpl = vi.fn(async () => {})

    const handle = createUserWidgetsWatcher(
      dir,
      (target, listener) => {
        if (target === dir) {
          dirWatchAttempts += 1

          if (!dirExists) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          }

          return new FakeWatcher(listener) as unknown as FSWatcher
        }

        expect(target).toBe(parentDir)
        parentWatcher = new FakeWatcher(listener)

        return parentWatcher as unknown as FSWatcher
      },
      loadImpl
    )

    try {
      expect(dirWatchAttempts).toBe(1)

      // Unrelated writes in HERMES_HOME must be ignored without attempting fs.watch(dir).
      parentWatcher.listener('change', 'state.db-wal')
      parentWatcher.listener('rename', 'logs')
      parentWatcher.listener('change', null)
      expect(dirWatchAttempts).toBe(1)
      expect(parentWatcher.closed).toBe(false)
      expect(loadImpl).not.toHaveBeenCalled()

      // Matching basename(dir) attaches the child watcher, closes parent, and scans.
      dirExists = true
      parentWatcher.listener('rename', 'tui-widgets')
      expect(dirWatchAttempts).toBe(2)
      expect(parentWatcher.closed).toBe(true)
      expect(loadImpl).toHaveBeenCalledWith(dir)
    } finally {
      handle.close()
    }
  })
})
