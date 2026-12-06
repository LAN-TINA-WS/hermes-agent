import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { test } from 'vitest'

import { waitForDashboardPortAnnouncement } from './backend-ready'
import { selectSurvivingMainWindow, sendToLiveBrowserWindows } from './main-window-lifecycle'
import { buildFetchJsonHeaders } from './oauth-net-request'
import { SshConnection } from './ssh-connection'

const ELECTRON_DIR = path.dirname(fileURLToPath(import.meta.url))

test('#5: waitForDashboardPortAnnouncement captures early READY line emitted before async yield and supports AbortSignal', async () => {
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdout })
  const abortController = new AbortController()

  // Construct portPromise synchronously BEFORE attaching a second stdout listener
  // (like rememberLog) or yielding across await advanceBootProgress().
  const portPromise = waitForDashboardPortAnnouncement(child, {
    signal: abortController.signal,
    timeoutMs: 2_000
  })

  const logs: string[] = []
  child.stdout.on('data', chunk => logs.push(chunk.toString()))

  // Backend emits READY immediately while main process is awaiting advanceBootProgress().
  stdout.write('HERMES_BACKEND_READY port=43123\n')
  await new Promise(resolve => setTimeout(resolve, 25))

  const port = await portPromise
  assert.equal(port, 43123)
  assert.equal(logs.join('').includes('HERMES_BACKEND_READY port=43123'), true)

  // AbortSignal immediately settles and detaches stdout/child listeners.
  const stdout2 = new PassThrough()
  const child2 = Object.assign(new EventEmitter(), { stdout: stdout2 })
  const ac2 = new AbortController()
  const p2 = waitForDashboardPortAnnouncement(child2, { signal: ac2.signal, timeoutMs: 30_000 })
  ac2.abort()
  await assert.rejects(p2, /aborted/i)
  assert.equal(stdout2.listenerCount('data'), 0)
  assert.equal(child2.listenerCount('exit'), 0)
})

test('#4 & #5: main.ts guards spawnPoolBackend identity/shutdown and constructs portPromise before rememberLog/advanceBootProgress', () => {
  const mainSrc = fs.readFileSync(path.join(ELECTRON_DIR, 'main.ts'), 'utf8')

  // #4: spawnPoolBackend checks shutdown + backendPool.get(profile) === entry and gates delete on identity.
  const poolStart = mainSrc.indexOf('async function spawnPoolBackend(')
  const poolEnd = mainSrc.indexOf('function stopPoolBackend(')
  assert.ok(poolStart > 0 && poolEnd > poolStart)
  const poolSrc = mainSrc.slice(poolStart, poolEnd)
  assert.match(poolSrc, /!isShuttingDown && backendPool\.get\(profile\) === entry/)
  assert.match(poolSrc, /if \(!isEntryCurrent\(\)\) \{\s*stopBackendChild\(child\)/)
  assert.match(poolSrc, /if \(backendPool\.get\(profile\) === entry\) \{\s*backendPool\.delete\(profile\)/)

  // #5: startHermes constructs portPromise synchronously BEFORE rememberLog and advanceBootProgress('backend.port').
  const startHermesIdx = mainSrc.indexOf('async function startHermes(')
  assert.ok(startHermesIdx > 0)
  const startHermesSrc = mainSrc.slice(startHermesIdx, startHermesIdx + 10_000)
  const portPromisePos = startHermesSrc.indexOf('const portPromise = waitForDashboardPortAnnouncement(hermesProcess')
  const rememberLogPos = startHermesSrc.indexOf("hermesProcess.stdout.on('data', rememberLog)")
  const advancePortPos = startHermesSrc.indexOf("await advanceBootProgress('backend.port'")
  assert.ok(portPromisePos > 0 && rememberLogPos > 0 && advancePortPos > 0)
  assert.ok(
    portPromisePos < rememberLogPos,
    'portPromise must attach before rememberLog switches stdout to flowing mode'
  )
  assert.ok(portPromisePos < advancePortPos, 'portPromise must attach before awaiting advanceBootProgress')
})

test('#12: resolveElectronRebuildCli resolves a runnable JS CLI entry (not .bin/electron-rebuild sh wrapper)', () => {
  const scriptPath = path.resolve(ELECTRON_DIR, '../scripts/stage-native-deps.mjs')
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[2]).href); console.log(m.resolveElectronRebuildCli());',
      'probe-runner',
      scriptPath
    ],
    { encoding: 'utf8', timeout: 10_000 }
  )

  assert.equal(probe.status, 0, `failed to resolve rebuild CLI: ${probe.stderr}`)
  const cliPath = probe.stdout.trim()

  assert.equal(fs.existsSync(cliPath), true)
  assert.match(cliPath, /\.js$/i)
  assert.equal(cliPath.includes('.bin'), false)

  const res = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(res.status, 0, `expected node ${cliPath} --help to exit 0, stderr=${res.stderr}`)
})

test('#13: buildFetchJsonHeaders omits X-Hermes-Session-Token when token is null, undefined, or empty', () => {
  const withNull = buildFetchJsonHeaders({
    bearer: 'oauth-at-123',
    bodyLength: 42,
    contentType: 'application/json',
    token: null
  })
  assert.equal('X-Hermes-Session-Token' in withNull, false)
  assert.equal(withNull.Authorization, 'Bearer oauth-at-123')
  assert.equal(withNull['Content-Length'], '42')

  const withUndefined = buildFetchJsonHeaders({
    contentType: 'application/json',
    token: undefined
  })
  assert.equal('X-Hermes-Session-Token' in withUndefined, false)

  const withEmpty = buildFetchJsonHeaders({
    contentType: 'application/json',
    token: ''
  })
  assert.equal('X-Hermes-Session-Token' in withEmpty, false)

  const withToken = buildFetchJsonHeaders({
    contentType: 'application/json',
    token: 'session-tok'
  })
  assert.equal(withToken['X-Hermes-Session-Token'], 'session-tok')
})

test('#14: sendToLiveBrowserWindows skips destroyed windows/webContents and selectSurvivingMainWindow promotes live chat window', () => {
  const delivered: Array<{ id: string; channel: string; payload: unknown }> = []

  const makeWin = (id: string, opts: { winDestroyed?: boolean; wcDestroyed?: boolean } = {}) => ({
    id,
    isDestroyed: () => Boolean(opts.winDestroyed),
    get webContents() {
      if (opts.winDestroyed) {
        throw new Error('Object has been destroyed')
      }

      return {
        isDestroyed: () => Boolean(opts.wcDestroyed),
        send: (channel: string, payload: unknown) => {
          delivered.push({ channel, id, payload })
        }
      }
    }
  })

  const live = makeWin('live')
  const destroyedWin = makeWin('destroyed-win', { winDestroyed: true })
  const destroyedWc = makeWin('destroyed-wc', { wcDestroyed: true })

  // Must not throw when a destroyed window throws on `.webContents` access!
  const count = sendToLiveBrowserWindows([destroyedWin, destroyedWc, live], 'hermes:updates:progress', {
    stage: 'done'
  })
  assert.equal(count, 1)
  assert.deepEqual(delivered, [{ channel: 'hermes:updates:progress', id: 'live', payload: { stage: 'done' } }])

  const closingMain = makeWin('main')
  const inst = makeWin('instance-1')
  const sess = makeWin('session-1')

  // Prefers live instance window over session window.
  assert.equal(selectSurvivingMainWindow(closingMain, [destroyedWin, inst], [sess]), inst)
  // Falls back to live session window when no instance windows survive.
  assert.equal(selectSurvivingMainWindow(closingMain, [destroyedWin], [destroyedWc, sess]), sess)
  // Returns null when nothing survives.
  assert.equal(selectSurvivingMainWindow(closingMain, [closingMain, destroyedWin], [destroyedWc]), null)
})

test('#15: SshConnection.close() in Windows no-mux mode stops all tunnels with Promise.allSettled, runs taskkill fallback on wedged child, and never throws', async () => {
  const killedPids: number[] = []
  const logs: string[] = []

  const conn = new SshConnection(
    { host: 'example.com', user: 'alice' },
    {
      forceKillTree: (pid: number) => killedPids.push(pid),
      mux: false,
      platform: 'win32',
      rememberLog: (line: string) => logs.push(line),
      tunnelStopTimeoutMs: 40
    }
  )

  conn._opened = true

  // Tunnel 1: wedged ssh.exe that ignores child.kill() and never emits 'exit'.
  const wedgedChild = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    kill: () => true,
    pid: 9001,
    signalCode: null as string | null
  })

  // Tunnel 2: healthy ssh.exe that exits immediately on kill().
  let healthyKilled = false
  const healthyChild = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    kill: () => {
      healthyKilled = true
      healthyChild.exitCode = 0
      queueMicrotask(() => healthyChild.emit('exit', 0, null))

      return true
    },
    pid: 9002,
    signalCode: null as string | null
  })

  // Tunnel 3: child whose kill() refuses (returns false).
  const refusedChild = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    kill: () => false,
    pid: 9003,
    signalCode: null as string | null
  })

  conn._tunnels.set('127.0.0.1:10001:127.0.0.1:8001', { child: wedgedChild })
  conn._tunnels.set('127.0.0.1:10002:127.0.0.1:8002', { child: healthyChild })
  conn._tunnels.set('127.0.0.1:10003:127.0.0.1:8003', { child: refusedChild })

  // Must NEVER reject even though tunnel 1 timed out and tunnel 3 refused kill().
  await assert.doesNotReject(() => conn.close())

  assert.equal(healthyKilled, true, 'sibling tunnel must still be terminated even when earlier tunnel wedges')
  assert.equal(killedPids.includes(9001), true, 'wedged tunnel must invoke Windows taskkill fallback')
  assert.equal(killedPids.includes(9003), true, 'refused tunnel must invoke Windows taskkill fallback')
  assert.equal(conn._tunnels.size, 0, '_tunnels must be cleared in finally')
  assert.equal(conn._opened, false, '_opened must reset to false in finally')
})
