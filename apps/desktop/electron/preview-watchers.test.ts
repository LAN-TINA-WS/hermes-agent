import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, test, vi } from 'vitest'

import { createPreviewWatcherRegistry, type FSWatcherLike } from './preview-watchers'

class FakeSender extends EventEmitter {
  id: number
  destroyed = false
  sent: Array<{ channel: string; payload: unknown }> = []

  constructor(id: number) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

class FakeWatcher extends EventEmitter implements FSWatcherLike {
  closed = false
  listener: (eventType: string, filename: string | Buffer | null) => void

  constructor(listener: (eventType: string, filename: string | Buffer | null) => void) {
    super()
    this.listener = listener
  }

  close(): void {
    this.closed = true
  }
}

afterEach(() => {
  vi.useRealTimers()
})

test('watchFile and watchDirectory attach error handler and auto-close on watcher error', () => {
  vi.useFakeTimers()

  const watchers: FakeWatcher[] = []
  const errors: unknown[] = []
  const sender = new FakeSender(10)

  const registry = createPreviewWatcherRegistry({
    fileExists: () => true,
    fsWatch: (_p, listener) => {
      const w = new FakeWatcher(listener)

      watchers.push(w)

      return w
    },
    onError: err => errors.push(err),
    statSync: () => ({ isDirectory: () => true })
  })

  const dirWatch = registry.watchDirectory({
    dirPath: '/workspace/plugins',
    sender,
    urlFromPath: p => pathToFileURL(p).toString()
  })

  assert.equal(registry.size(), 1)
  assert.equal(watchers[0].listenerCount('error'), 1)

  watchers[0].listener('change', 'plugin.js')
  watchers[0].emit('error', new Error('EPERM: directory deleted'))

  vi.advanceTimersByTime(200)

  assert.equal(errors.length, 1)
  assert.equal(watchers[0].closed, true)
  assert.equal(registry.size(), 0)
  assert.equal(sender.sent.length, 0)
  assert.equal(registry.stop(dirWatch.id), false)
})

test('events route to originating sender (multi-window isolation) with 120ms debounce', async () => {
  vi.useFakeTimers()

  const watchers: FakeWatcher[] = []
  const senderA = new FakeSender(1)
  const senderB = new FakeSender(2)

  const registry = createPreviewWatcherRegistry({
    fileExists: () => true,
    fsWatch: (_p, listener) => {
      const w = new FakeWatcher(listener)

      watchers.push(w)

      return w
    },
    statSync: () => ({ isDirectory: () => true })
  })

  const watchA = await registry.watchFile({
    resolveFilePath: async () => '/tmp/a/notes.md',
    sender: senderA,
    urlFromPath: p => `file://${p}`
  })

  const watchB = registry.watchDirectory({
    dirPath: '/tmp/b',
    sender: senderB,
    urlFromPath: p => `file://${p}`
  })

  watchers[0].listener('change', 'other.md')
  watchers[0].listener('change', 'notes.md')
  watchers[0].listener('change', 'notes.md')
  watchers[1].listener('rename', 'item')

  vi.advanceTimersByTime(119)
  assert.equal(senderA.sent.length, 0)
  assert.equal(senderB.sent.length, 0)

  vi.advanceTimersByTime(1)
  assert.equal(senderA.sent.length, 1)
  assert.equal(senderA.sent[0].channel, 'hermes:preview-file-changed')
  assert.deepEqual(senderA.sent[0].payload, {
    id: watchA.id,
    path: '/tmp/a/notes.md',
    url: 'file:///tmp/a/notes.md'
  })

  assert.equal(senderB.sent.length, 1)
  const expectedDir = path.resolve('/tmp/b')

  assert.deepEqual(senderB.sent[0].payload, {
    id: watchB.id,
    path: expectedDir,
    url: `file://${expectedDir}`
  })
})

test('sender lifecycle closes watchers on main-frame reload/crash/destroy while keeping HashRouter and iframes alive', () => {
  const watchers: FakeWatcher[] = []
  const sender = new FakeSender(7)

  const registry = createPreviewWatcherRegistry({
    fileExists: () => true,
    fsWatch: (_p, listener) => {
      const w = new FakeWatcher(listener)

      watchers.push(w)

      return w
    },
    statSync: () => ({ isDirectory: () => true })
  })

  for (let i = 0; i < 15; i += 1) {
    registry.watchDirectory({
      dirPath: `/tmp/dir-${i}`,
      sender,
      urlFromPath: p => `file://${p}`
    })
  }

  assert.equal(registry.size(), 15)
  assert.equal(sender.listenerCount('destroyed'), 1)
  assert.equal(sender.listenerCount('did-start-navigation'), 1)
  assert.equal(sender.listenerCount('render-process-gone'), 1)

  // HashRouter in-place navigation and iframe navigation must NOT close watchers.
  sender.emit('did-start-navigation', { isInPlace: true, isMainFrame: true })
  sender.emit('did-start-navigation', { isInPlace: false, isMainFrame: false })
  assert.equal(registry.size(), 15)

  // Main-frame document navigation tears down all watchers for that sender and detaches listeners.
  sender.emit('did-start-navigation', { isInPlace: false, isMainFrame: true })
  assert.equal(registry.size(), 0)
  assert.equal(watchers.every(w => w.closed), true)
  assert.equal(sender.listenerCount('destroyed'), 0)
  assert.equal(sender.listenerCount('did-start-navigation'), 0)
  assert.equal(sender.listenerCount('render-process-gone'), 0)
})

test('watchFile aborts cleanly if sender destroys or navigates while resolveFilePath is awaiting', async () => {
  const watchers: FakeWatcher[] = []
  const sender = new FakeSender(9)
  let resolvePath!: (value: string) => void

  const registry = createPreviewWatcherRegistry({
    fileExists: () => true,
    fsWatch: (_p, listener) => {
      const w = new FakeWatcher(listener)

      watchers.push(w)

      return w
    }
  })

  const pending = registry.watchFile({
    resolveFilePath: () =>
      new Promise<string>(resolve => {
        resolvePath = resolve
      }),
    sender,
    urlFromPath: p => `file://${p}`
  })

  sender.emit('render-process-gone')
  resolvePath('/tmp/late.md')

  await assert.rejects(pending, /cancelled/)
  assert.equal(watchers.length, 0)
  assert.equal(registry.size(), 0)
  assert.equal(sender.listenerCount('destroyed'), 0)
})

test('debounce callback skips sending when sender becomes destroyed before timer fires', () => {
  vi.useFakeTimers()

  const watchers: FakeWatcher[] = []
  const sender = new FakeSender(11)

  const registry = createPreviewWatcherRegistry({
    fileExists: () => true,
    fsWatch: (_p, listener) => {
      const w = new FakeWatcher(listener)

      watchers.push(w)

      return w
    },
    statSync: () => ({ isDirectory: () => true })
  })

  registry.watchDirectory({
    dirPath: '/tmp/watch',
    sender,
    urlFromPath: p => `file://${p}`
  })

  watchers[0].listener('change', 'a.txt')
  sender.destroyed = true
  vi.advanceTimersByTime(150)

  assert.equal(sender.sent.length, 0)
})

test('watchFile matches filenames case-insensitively on win32 and emits deleted: true when file vanishes', async () => {
  vi.useFakeTimers()

  const watchers: FakeWatcher[] = []
  const sender = new FakeSender(12)
  let exists = true

  const registry = createPreviewWatcherRegistry({
    fileExists: () => exists,
    fsWatch: (_p, listener) => {
      const w = new FakeWatcher(listener)

      watchers.push(w)

      return w
    },
    platform: 'win32'
  })

  const watched = await registry.watchFile({
    resolveFilePath: async () => 'C:\\repo\\Notes.MD',
    sender,
    urlFromPath: p => `file:///${p.replace(/\\/g, '/')}`
  })

  // Windows watcher reports lower-cased filename; must still match.
  watchers[0].listener('change', 'notes.md')
  vi.advanceTimersByTime(130)
  assert.equal(sender.sent.length, 1)
  assert.deepEqual(sender.sent[0].payload, {
    id: watched.id,
    path: 'C:\\repo\\Notes.MD',
    url: 'file:///C:/repo/Notes.MD'
  })

  // When the file is deleted, emit { deleted: true } instead of dropping the event.
  exists = false
  watchers[0].listener('rename', 'NOTES.MD')
  vi.advanceTimersByTime(130)
  assert.equal(sender.sent.length, 2)
  assert.deepEqual(sender.sent[1].payload, {
    deleted: true,
    id: watched.id,
    path: 'C:\\repo\\Notes.MD',
    url: 'file:///C:/repo/Notes.MD'
  })
})
