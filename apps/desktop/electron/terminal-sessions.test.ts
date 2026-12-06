import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { afterEach, test, vi } from 'vitest'

import {
  clampTerminalDimension,
  createTerminalDataBatcher,
  createTerminalSessionManager,
  normalizeTerminalSize,
  type PtyLike,
  resolveSafeTerminalCwd,
  sanitizeTerminalShellEnv
} from './terminal-sessions'

class FakeSender extends EventEmitter {
  id: number
  destroyed = false
  events: Array<{ channel: string; payload: unknown }> = []

  constructor(id: number) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.events.push({ channel, payload })
  }
}

class FakePty implements PtyLike {
  pid = 4242
  killed = false
  paused = 0
  resumed = 0
  writes: string[] = []
  resizes: Array<{ cols: number; rows: number }> = []
  throwOnWrite = false
  throwOnResize = false
  dataListeners = new Set<(data: string) => void>()
  exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>()
  disposedData = 0
  disposedExit = 0

  write(data: string): void {
    if (this.throwOnWrite) {
      throw new Error('Cannot write to exited pty')
    }

    this.writes.push(data)
  }

  resize(cols: number, rows: number): void {
    if (this.throwOnResize) {
      throw new Error('Cannot resize a pty that has already exited')
    }

    this.resizes.push({ cols, rows })
  }

  kill(): void {
    this.killed = true
  }

  pause(): void {
    this.paused += 1
  }

  resume(): void {
    this.resumed += 1
  }

  onData(listener: (data: string) => void) {
    this.dataListeners.add(listener)

    return {
      dispose: () => {
        this.disposedData += 1
        this.dataListeners.delete(listener)
      }
    }
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
    this.exitListeners.add(listener)

    return {
      dispose: () => {
        this.disposedExit += 1
        this.exitListeners.delete(listener)
      }
    }
  }

  emitData(chunk: string): void {
    for (const listener of this.dataListeners) {
      listener(chunk)
    }
  }

  emitExit(exitCode = 0, signal?: number): void {
    for (const listener of this.exitListeners) {
      listener({ exitCode, signal })
    }
  }
}

afterEach(() => {
  vi.useRealTimers()
})

test('clampTerminalDimension and normalizeTerminalSize clamp to [2, 1000] and reject non-finite values', () => {
  assert.equal(clampTerminalDimension(undefined, 80), 80)
  assert.equal(clampTerminalDimension(null, 80), 80)
  assert.equal(clampTerminalDimension(NaN, 80), 80)
  assert.equal(clampTerminalDimension(Infinity, 80), 80)
  assert.equal(clampTerminalDimension(-Infinity, 80), 80)
  assert.equal(clampTerminalDimension('abc', 80), 80)
  assert.equal(clampTerminalDimension('', 80), 80)
  assert.equal(clampTerminalDimension(0, 80), 2)
  assert.equal(clampTerminalDimension(-10, 80), 2)
  assert.equal(clampTerminalDimension(80.9, 80), 80)
  assert.equal(clampTerminalDimension(5000, 80), 1000)
  assert.equal(clampTerminalDimension('1e5', 80), 1000)
  assert.equal(clampTerminalDimension('120', 80), 120)

  assert.deepEqual(normalizeTerminalSize({ cols: 99999, rows: -5 }), { cols: 1000, rows: 2 })
  assert.deepEqual(normalizeTerminalSize(null), { cols: 80, rows: 24 })
})

test('start aborts cleanly if sender destroys or navigates during async resolveTarget', async () => {
  const sender = new FakeSender(1)
  const manager = createTerminalSessionManager()
  let spawnCalls = 0
  let resolveTarget!: () => void

  const pending = manager.start({
    resolveTarget: () =>
      new Promise<null>(resolve => {
        resolveTarget = () => resolve(null)
      }),
    sender,
    spawnPty: () => {
      spawnCalls += 1

      return { pty: new FakePty(), result: { id: 'x' } }
    }
  })

  sender.emit('did-start-navigation', { isInPlace: false, isMainFrame: true })
  resolveTarget()

  await assert.rejects(pending, /cancelled/)
  assert.equal(spawnCalls, 0)
  assert.equal(manager.size(), 0)
  assert.equal(sender.listenerCount('destroyed'), 0)
})

test('sender lifecycle preserves HashRouter/iframe navigations and cleans up on reload/crash/dispose', async () => {
  const sender = new FakeSender(2)
  const manager = createTerminalSessionManager()
  const ptys: FakePty[] = []

  for (let i = 0; i < 12; i += 1) {
    await manager.start({
      id: `term-${i}`,
      resolveTarget: async () => null,
      sender,
      spawnPty: () => {
        const pty = new FakePty()

        ptys.push(pty)

        return { pty, result: { id: `term-${i}` } }
      }
    })
  }

  assert.equal(manager.size(), 12)
  assert.equal(sender.listenerCount('destroyed'), 1)
  assert.equal(sender.listenerCount('did-start-navigation'), 1)
  assert.equal(sender.listenerCount('render-process-gone'), 1)

  // In-place HashRouter & iframe navigations keep terminals alive.
  sender.emit('did-start-navigation', { isInPlace: true, isMainFrame: true })
  sender.emit('did-start-navigation', { isInPlace: false, isMainFrame: false })
  assert.equal(manager.size(), 12)

  // Main-frame navigation disposes all 12 terminals and detaches listeners.
  sender.emit('did-start-navigation', { isInPlace: false, isMainFrame: true })
  assert.equal(manager.size(), 0)
  assert.equal(
    ptys.every(p => p.killed && p.disposedData === 1 && p.disposedExit === 1),
    true
  )
  assert.equal(sender.listenerCount('destroyed'), 0)
  assert.equal(sender.listenerCount('did-start-navigation'), 0)
  assert.equal(sender.listenerCount('render-process-gone'), 0)
})

test('write and resize wrap PTY errors returning false and clamp resize dimensions', async () => {
  const sender = new FakeSender(3)
  const manager = createTerminalSessionManager()
  const pty = new FakePty()

  await manager.start({
    id: 't1',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty, result: { id: 't1' } })
  })

  assert.equal(manager.write('t1', 'ls\n'), true)
  assert.deepEqual(pty.writes, ['ls\n'])

  assert.equal(manager.resize('t1', { cols: 2000, rows: 1 }), true)
  assert.deepEqual(pty.resizes, [{ cols: 1000, rows: 2 }])

  pty.throwOnWrite = true
  pty.throwOnResize = true

  assert.equal(manager.write('t1', 'pwd\n'), false)
  assert.equal(manager.resize('t1', { cols: 80, rows: 24 }), false)
  assert.equal(manager.write('missing', 'hi'), false)
})

test('16ms coalescing flushes buffered data synchronously before exit and drops on explicit dispose', async () => {
  vi.useFakeTimers()

  const sender = new FakeSender(4)
  const manager = createTerminalSessionManager({ flushIntervalMs: 16 })
  const pty1 = new FakePty()

  await manager.start({
    id: 't-exit',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty1, result: { id: 't-exit' } })
  })

  pty1.emitData('hello ')
  pty1.emitData('world')
  assert.equal(sender.events.length, 0)

  // Process exits before the 16ms timer fires: data MUST flush synchronously before exit.
  pty1.emitExit(0)

  assert.deepEqual(
    sender.events.map(e => [e.channel, e.payload]),
    [
      ['hermes:terminal:t-exit:data', 'hello world'],
      ['hermes:terminal:t-exit:exit', { code: 0, signal: null }]
    ]
  )
  assert.equal(pty1.resumed, 0)
  assert.equal(sender.listenerCount('destroyed'), 0)

  // Explicit dispose cancels pending timers and drops buffered output without sending data/exit.
  const pty2 = new FakePty()

  await manager.start({
    id: 't-dispose',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty2, result: { id: 't-dispose' } })
  })

  pty2.emitData('should be dropped')
  assert.equal(manager.dispose('t-dispose'), true)
  vi.advanceTimersByTime(50)

  assert.equal(
    sender.events.some(e => e.channel.startsWith('hermes:terminal:t-dispose:')),
    false
  )
})

test('flow control pauses at highWater, slices surrogate-safely, and resumes below lowWater', () => {
  vi.useFakeTimers()

  const flushed: string[] = []
  let pauses = 0
  let resumes = 0

  const batcher = createTerminalDataBatcher({
    flushIntervalMs: 16,
    highWaterChars: 10,
    lowWaterChars: 4,
    maxFlushChars: 5,
    onFlush: chunk => flushed.push(chunk),
    onPause: () => {
      pauses += 1
    },
    onResume: () => {
      resumes += 1
    }
  })

  // Place a UTF-16 surrogate pair across index 4..5 so maxFlushChars=5 does not split it.
  const pair = '\u{1F680}' // 2 code units
  const text = `abcd${pair}efghij` // length 12 >= highWater(10)

  batcher.push(text)
  assert.equal(pauses, 1)
  assert.equal(batcher.isPaused(), true)

  vi.advanceTimersByTime(16)
  // First slice stops at 'abcd' (len 4) to avoid splitting the surrogate pair; remaining = 8 > lowWater(4)
  assert.equal(flushed[0], 'abcd')
  assert.equal(resumes, 0)

  vi.advanceTimersByTime(16)
  // Second slice emits `${pair}efg` (len 5), remaining = 'hij' (len 3 <= lowWater 4) -> resumes!
  assert.equal(flushed[1], `${pair}efg`)
  assert.equal(resumes, 1)
  assert.equal(batcher.isPaused(), false)

  vi.advanceTimersByTime(16)
  assert.equal(flushed[2], 'hij')
  assert.equal(flushed.join(''), text)
})

test('disposeBySshScope and disposeAll clean up matching/all sessions', async () => {
  const sender = new FakeSender(5)
  const manager = createTerminalSessionManager()
  const ptySsh = new FakePty()
  const ptyLocal = new FakePty()

  await manager.start({
    id: 'ssh-1',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ meta: { sshScope: 'prod' }, pty: ptySsh, result: { id: 'ssh-1' } })
  })

  await manager.start({
    id: 'local-1',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: ptyLocal, result: { id: 'local-1' } })
  })

  manager.disposeBySshScope('prod')
  assert.equal(ptySsh.killed, true)
  assert.equal(ptyLocal.killed, false)
  assert.equal(manager.size(), 1)

  manager.disposeAll()
  assert.equal(ptyLocal.killed, true)
  assert.equal(manager.size(), 0)
  assert.equal(sender.listenerCount('destroyed'), 0)
})

test('killProcessTree runs before pty.kill with async mode on single dispose and sync mode on disposeAll', async () => {
  const sender = new FakeSender(6)
  const order: Array<string> = []

  const manager = createTerminalSessionManager({
    killProcessTree: (pid, opts) => {
      order.push(`tree:${pid}:${opts?.sync ? 'sync' : 'async'}`)
    }
  })

  const makeTrackedPty = (pid: number) => {
    const pty = new FakePty()

    pty.pid = pid
    const origKill = pty.kill.bind(pty)

    pty.kill = () => {
      order.push(`pty:${pid}`)
      origKill()
    }

    return pty
  }

  const pty1 = makeTrackedPty(1001)
  const pty2 = makeTrackedPty(1002)

  await manager.start({
    id: 'tab-1',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty1, result: { id: 'tab-1' } })
  })

  await manager.start({
    id: 'tab-2',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty2, result: { id: 'tab-2' } })
  })

  manager.dispose('tab-1')
  manager.disposeAll()

  assert.deepEqual(order, ['tree:1001:async', 'pty:1001', 'tree:1002:sync', 'pty:1002'])
})

test('async killProcessTree defers pty.kill until completion callback and fires fallback timer if hung', async () => {
  vi.useFakeTimers()

  const sender = new FakeSender(7)
  const completions: Array<() => void> = []
  const manager = createTerminalSessionManager({
    killProcessTree: (_pid, opts) => {
      if (opts?.sync) {
        return false
      }

      if (opts?.onComplete) {
        completions.push(opts.onComplete)
      }

      return true
    },
    killProcessTreeTimeoutMs: 500
  })

  const pty1 = new FakePty()
  let pty1Kills = 0
  pty1.kill = () => {
    pty1Kills += 1
    pty1.killed = true
  }

  const pty2 = new FakePty()
  let pty2Kills = 0
  pty2.kill = () => {
    pty2Kills += 1
    pty2.killed = true
  }

  await manager.start({
    id: 'async-cb',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty1, result: {} })
  })
  await manager.start({
    id: 'async-timeout',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty2, result: {} })
  })

  // Callback path: pty.kill() is NOT called before taskkill completes.
  manager.dispose('async-cb')
  assert.equal(pty1Kills, 0)
  assert.equal(completions.length, 1)

  completions[0]()
  assert.equal(pty1Kills, 1)

  // Advancing past fallback timer must not double-kill pty1.
  vi.advanceTimersByTime(600)
  assert.equal(pty1Kills, 1)

  // Hung taskkill path: fallback timer forces pty2.kill() once.
  manager.dispose('async-timeout')
  assert.equal(pty2Kills, 0)
  vi.advanceTimersByTime(500)
  assert.equal(pty2Kills, 1)

  // Late callback after fallback timer must not double-kill pty2.
  completions[1]()
  assert.equal(pty2Kills, 1)
})

test('concurrent start with duplicate explicit ID rejects via pendingIds and prevents PTY leak', async () => {
  const sender = new FakeSender(8)
  const manager = createTerminalSessionManager()
  let releaseTarget!: () => void
  let spawns = 0
  const pty1 = new FakePty()

  const first = manager.start({
    id: 'dup-id',
    resolveTarget: () =>
      new Promise<null>(resolve => {
        releaseTarget = () => resolve(null)
      }),
    sender,
    spawnPty: () => {
      spawns += 1

      return { pty: pty1, result: { id: 'dup-id' } }
    }
  })

  assert.equal(manager.has('dup-id'), true)

  // Second concurrent start with the same explicit ID must reject synchronously.
  await assert.rejects(
    manager.start({
      id: 'dup-id',
      resolveTarget: async () => null,
      sender,
      spawnPty: () => {
        spawns += 1

        return { pty: new FakePty(), result: { id: 'dup-id' } }
      }
    }),
    /already starting/i
  )

  releaseTarget()
  await first
  assert.equal(spawns, 1)
  assert.equal(manager.size(), 1)

  // Sequential start reusing an active ID disposes the old PTY cleanly instead of leaking it.
  const pty2 = new FakePty()
  await manager.start({
    id: 'dup-id',
    resolveTarget: async () => null,
    sender,
    spawnPty: () => ({ pty: pty2, result: { id: 'dup-id' } })
  })

  assert.equal(pty1.killed, true)
  assert.equal(pty2.killed, false)
  assert.equal(manager.size(), 1)
  manager.disposeAll()
  assert.equal(pty2.killed, true)
})

test('sanitizeTerminalShellEnv strips auth tokens & Electron overrides and resolveSafeTerminalCwd blocks UNC before statSync', () => {
  const env = sanitizeTerminalShellEnv(
    {
      ELECTRON_DISABLE_SANDBOX: '1',
      ELECTRON_RUN_AS_NODE: '1',
      HERMES_DASHBOARD_SESSION_TOKEN: 'secret-session',
      HERMES_DESKTOP_REMOTE_TOKEN: 'secret-remote',
      NODE_OPTIONS: '--inspect=9229',
      No_Color: '1',
      NPM_CONFIG_PREFIX: '/tmp/npm',
      USER_SAFE_VAR: 'keep-me'
    },
    { appVersion: '1.2.3' }
  )

  assert.equal('HERMES_DESKTOP_REMOTE_TOKEN' in env, false)
  assert.equal('HERMES_DASHBOARD_SESSION_TOKEN' in env, false)
  assert.equal('ELECTRON_DISABLE_SANDBOX' in env, false)
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false)
  assert.equal('NODE_OPTIONS' in env, false)
  assert.equal('No_Color' in env, false)
  assert.equal('NPM_CONFIG_PREFIX' in env, false)
  assert.equal(env.USER_SAFE_VAR, 'keep-me')
  assert.equal(env.HERMES_DESKTOP_TERMINAL, '1')
  assert.equal(env.TERM_PROGRAM_VERSION, '1.2.3')

  let statCalls = 0
  const home = 'C:\\Users\\test'
  const safeStat = () => {
    statCalls += 1

    return { isDirectory: () => true }
  }

  assert.equal(resolveSafeTerminalCwd('\\\\attacker\\share\\dir', { homeDir: home, statSync: safeStat }), home)
  assert.equal(resolveSafeTerminalCwd('//attacker/share/dir', { homeDir: home, statSync: safeStat }), home)
  assert.equal(resolveSafeTerminalCwd('\\\\?\\C:\\Windows', { homeDir: home, statSync: safeStat }), home)
  assert.equal(resolveSafeTerminalCwd('C:\\tmp\\foo::$DATA', { homeDir: home, statSync: safeStat }), home)
  assert.equal(statCalls, 0, 'statSync must NEVER be called for UNC/device/ADS cwds')
})
