/**
 * Tests for electron/desktop-uninstall.ts.
 *
 * Run with: node --test electron/desktop-uninstall.test.ts
 * (Wired into npm test:desktop:platforms in package.json.)
 *
 * These are the pure helpers behind the desktop Chat GUI uninstaller: the
 * mode → CLI-flag mapping, the running-app-bundle resolution per OS, and the
 * cleanup-script builders (POSIX + Windows).
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import {
  buildPosixCleanupScript,
  buildWindowsCleanupScript,
  type DesktopUninstallExecutionDeps,
  executeDesktopUninstall,
  modeRemovesAgent,
  modeRemovesUserData,
  resolveRemovableAppPath,
  shouldRemoveAppBundle,
  UNINSTALL_MODES,
  uninstallArgsForMode
} from './desktop-uninstall'

// --- uninstallArgsForMode ---

test('uninstallArgsForMode maps each mode to the module-runner argv', () => {
  assert.deepEqual(uninstallArgsForMode('gui'), ['-m', 'hermes_cli.uninstall', '--mode', 'gui'])
  assert.deepEqual(uninstallArgsForMode('lite'), ['-m', 'hermes_cli.uninstall', '--mode', 'lite'])
  assert.deepEqual(uninstallArgsForMode('full'), ['-m', 'hermes_cli.uninstall', '--mode', 'full'])
})

test('uninstallArgsForMode throws on an unknown mode (no silent full wipe)', () => {
  assert.throws(() => uninstallArgsForMode('nuke'), /Unknown uninstall mode/)
  assert.throws(() => uninstallArgsForMode(''), /Unknown uninstall mode/)
})

test('UNINSTALL_MODES lists exactly the three supported modes', () => {
  assert.deepEqual([...UNINSTALL_MODES].sort(), ['full', 'gui', 'lite'])
})

// --- modeRemovesAgent / modeRemovesUserData ---

test('mode predicates classify what each mode removes', () => {
  assert.equal(modeRemovesAgent('gui'), false)
  assert.equal(modeRemovesAgent('lite'), true)
  assert.equal(modeRemovesAgent('full'), true)

  assert.equal(modeRemovesUserData('gui'), false)
  assert.equal(modeRemovesUserData('lite'), false)
  assert.equal(modeRemovesUserData('full'), true)
})

// --- resolveRemovableAppPath ---

test('resolveRemovableAppPath finds the .app bundle on macOS', () => {
  assert.equal(
    resolveRemovableAppPath('/Applications/Hermes.app/Contents/MacOS/Hermes', 'darwin'),
    '/Applications/Hermes.app'
  )
  assert.equal(
    resolveRemovableAppPath('/Users/x/Applications/Hermes.app/Contents/MacOS/Hermes', 'darwin'),
    '/Users/x/Applications/Hermes.app'
  )
})

test('resolveRemovableAppPath: dev-run .app resolves (safety is shouldRemoveAppBundle, not null)', () => {
  // A dev run from node_modules' Electron DOES resolve to a .app — the real
  // dev-run safety gate is shouldRemoveAppBundle(isPackaged=false,...), not a
  // null return here. This test documents that contract.
  assert.equal(
    resolveRemovableAppPath('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', 'darwin'),
    '/repo/node_modules/electron/dist/Electron.app'
  )
  assert.equal(shouldRemoveAppBundle(false, '/repo/node_modules/electron/dist/Electron.app'), false)
  // A bare path with no .app ancestor → null.
  assert.equal(resolveRemovableAppPath('/usr/bin/electron', 'darwin'), null)
})

test('resolveRemovableAppPath finds the install dir on Windows', () => {
  assert.equal(
    resolveRemovableAppPath('C:\\Users\\x\\AppData\\Local\\Programs\\Hermes\\Hermes.exe', 'win32'),
    'C:\\Users\\x\\AppData\\Local\\Programs\\Hermes'
  )
  assert.equal(
    resolveRemovableAppPath('C:\\Users\\x\\AppData\\Local\\hermes-desktop\\Hermes.exe', 'win32'),
    'C:\\Users\\x\\AppData\\Local\\hermes-desktop'
  )
})

test('resolveRemovableAppPath returns null for an unrecognized Windows dir', () => {
  assert.equal(resolveRemovableAppPath('C:\\Temp\\foo\\Hermes.exe', 'win32'), null)
})

test('resolveRemovableAppPath uses APPIMAGE on Linux when set', () => {
  assert.equal(
    resolveRemovableAppPath('/tmp/.mount_HermesXXXX/hermes', 'linux', { APPIMAGE: '/home/x/Apps/Hermes.AppImage' }),
    '/home/x/Apps/Hermes.AppImage'
  )
})

test('resolveRemovableAppPath finds the unpacked dir on Linux', () => {
  assert.equal(resolveRemovableAppPath('/opt/hermes/linux-unpacked/hermes', 'linux', {}), '/opt/hermes/linux-unpacked')
  // A system-package install (/usr/bin) → null, left to apt/dnf.
  assert.equal(resolveRemovableAppPath('/usr/bin/hermes', 'linux', {}), null)
})

test('resolveRemovableAppPath returns null for an empty exe path', () => {
  assert.equal(resolveRemovableAppPath('', 'darwin'), null)
  assert.equal(resolveRemovableAppPath(null, 'win32'), null)
})

// --- shouldRemoveAppBundle ---

test('shouldRemoveAppBundle requires packaged AND a resolved path', () => {
  assert.equal(shouldRemoveAppBundle(true, '/Applications/Hermes.app'), true)
  assert.equal(shouldRemoveAppBundle(false, '/Applications/Hermes.app'), false)
  assert.equal(shouldRemoveAppBundle(true, null), false)
  assert.equal(shouldRemoveAppBundle(false, null), false)
})

// --- buildPosixCleanupScript ---

test('buildPosixCleanupScript waits for the PID, runs the uninstall module, removes bundle', () => {
  const script = buildPosixCleanupScript({
    desktopPid: 4321,
    pythonExe: '/home/x/.hermes/hermes-agent/venv/bin/python',
    pythonPath: null,
    agentRoot: '/home/x/.hermes/hermes-agent',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'gui'],
    appPath: '/opt/hermes/linux-unpacked',
    hermesHome: '/home/x/.hermes'
  })

  assert.match(script, /^#!\/bin\/bash/)
  assert.match(script, /pid=4321/)
  assert.match(script, /kill -0 "\$pid"/)
  // bounded wait (~30s), not unbounded
  assert.match(script, /seq 1 60/)
  assert.match(script, /'-m' 'hermes_cli\.uninstall' '--mode' 'gui'/)
  assert.match(script, /rm -rf '\/opt\/hermes\/linux-unpacked'/)
  assert.match(script, /export HERMES_HOME='\/home\/x\/\.hermes'/)
})

test('buildPosixCleanupScript exports PYTHONPATH when pythonPath is set (lite/full)', () => {
  const script = buildPosixCleanupScript({
    desktopPid: 1,
    pythonExe: '/usr/bin/python3',
    pythonPath: '/home/x/.hermes/hermes-agent',
    agentRoot: '/home/x/.hermes/hermes-agent',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'full'],
    appPath: null,
    hermesHome: '/home/x/.hermes'
  })

  // System python + source on PYTHONPATH so import hermes_cli works while the
  // venv is torn down.
  assert.match(script, /export PYTHONPATH='\/home\/x\/\.hermes\/hermes-agent'/)
  assert.match(script, /'\/usr\/bin\/python3' '-m' 'hermes_cli\.uninstall' '--mode' 'full'/)
})

test('buildPosixCleanupScript omits PYTHONPATH when pythonPath is null (gui)', () => {
  const script = buildPosixCleanupScript({
    desktopPid: 1,
    pythonExe: '/p/python',
    pythonPath: null,
    agentRoot: '/a',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'gui'],
    appPath: null,
    hermesHome: '/h'
  })

  assert.doesNotMatch(script, /export PYTHONPATH/)
})

test('buildPosixCleanupScript omits the bundle rm when appPath is null', () => {
  const script = buildPosixCleanupScript({
    desktopPid: 1,
    pythonExe: '/p/python',
    pythonPath: null,
    agentRoot: '/a',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'lite'],
    appPath: null,
    hermesHome: '/h'
  })

  assert.doesNotMatch(script, /rm -rf '\//)
  // Still runs the uninstall.
  assert.match(script, /'-m' 'hermes_cli\.uninstall' '--mode' 'lite'/)
})

test('buildPosixCleanupScript single-quote-escapes paths with apostrophes', () => {
  const script = buildPosixCleanupScript({
    desktopPid: 1,
    pythonExe: "/home/o'brien/python",
    pythonPath: null,
    agentRoot: '/a',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'gui'],
    appPath: null,
    hermesHome: '/h'
  })

  // The apostrophe is closed-escaped-reopened so the shell sees the literal.
  assert.match(script, /'\/home\/o'\\''brien\/python'/)
})

// --- buildWindowsCleanupScript ---

test('buildWindowsCleanupScript waits (bounded) for PID, runs uninstall, rmdir bundle', () => {
  const script = buildWindowsCleanupScript({
    desktopPid: 9988,
    pythonExe: 'C:\\Python313\\python.exe',
    pythonPath: 'C:\\hermes',
    agentRoot: 'C:\\hermes',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'full'],
    appPath: 'C:\\Users\\x\\AppData\\Local\\Programs\\Hermes',
    hermesHome: 'C:\\Users\\x\\AppData\\Local\\hermes'
  })

  assert.match(script, /@echo off/)
  assert.match(script, /set "PID=9988"/)
  // PYTHONPATH set so a system python can import hermes_cli from source.
  assert.match(script, /set "PYTHONPATH=C:\\hermes;%PYTHONPATH%"/)
  assert.match(script, /"C:\\Python313\\python.exe" "-m" "hermes_cli\.uninstall" "--mode" "full"/)
  // Bounded wait-loop (no infinite loop), pure cmd.exe for/f CSV PID match (no pipe/findstr).
  assert.match(script, /if %PID% leq 0 goto waited_done/)
  assert.match(script, /if %waited% geq 60 goto waited_done/)
  assert.match(script, /set "FOUND="/)
  assert.match(
    script,
    /for \/f "usebackq tokens=2 delims=," %%A in \(`tasklist \/NH \/FO CSV \/FI "PID eq %PID%" 2\^>nul`\) do if "%%~A"=="%PID%" set "FOUND=1"/
  )
  assert.match(script, /if not defined FOUND goto waited_done/)
  assert.doesNotMatch(script, /findstr/)
  assert.doesNotMatch(script, /\|\s*find\b/)
  assert.doesNotMatch(script, /find "%PID%"/) // the old substring-prone form is gone
  // Removal is a retry loop (Windows releases dir handles lazily).
  assert.match(script, /:rmloop/)
  assert.match(script, /rmdir \/s \/q "C:\\Users\\x\\AppData\\Local\\Programs\\Hermes" >nul 2>&1/)
  assert.match(script, /if %tries% geq 10 goto rmdone/)
  assert.match(script, /del "%~f0"/)
})

test('buildWindowsCleanupScript omits PYTHONPATH + rmdir when not needed (gui, no bundle)', () => {
  const script = buildWindowsCleanupScript({
    desktopPid: 2,
    pythonExe: 'C:\\h\\venv\\Scripts\\python.exe',
    pythonPath: null,
    agentRoot: 'C:\\h',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'gui'],
    appPath: null,
    hermesHome: 'C:\\h'
  })

  assert.doesNotMatch(script, /rmdir/)
  assert.doesNotMatch(script, /set "PYTHONPATH=/)
  assert.match(script, /ping -n 2 127\.0\.0\.1 >nul/)
  assert.doesNotMatch(script, /timeout \/t/)
})

test('buildWindowsCleanupScript uses ping instead of timeout in both waitloop and rmloop', () => {
  const script = buildWindowsCleanupScript({
    desktopPid: 44,
    pythonExe: 'C:\\Python313\\python.exe',
    pythonPath: 'C:\\hermes',
    agentRoot: 'C:\\hermes',
    uninstallArgs: ['-m', 'hermes_cli.uninstall', '--mode', 'full'],
    appPath: 'C:\\Users\\x\\AppData\\Local\\Programs\\Hermes',
    hermesHome: 'C:\\Users\\x\\AppData\\Local\\hermes'
  })

  const pingMatches = script.match(/ping -n 2 127\.0\.0\.1 >nul/g) || []

  assert.equal(pingMatches.length, 2)
  assert.doesNotMatch(script, /timeout\s+\/t/i)
  assert.match(script, /chcp 65001 >nul/)
  assert.match(script, /cd \/d "%TEMP%"/)
  assert.doesNotMatch(script, /cd \/d "C:\\hermes"/)
})

function makeUninstallDeps(overrides: Partial<DesktopUninstallExecutionDeps> = {}): {
  deps: DesktopUninstallExecutionDeps
  events: string[]
  flags: { uninstallInFlight: boolean; softRehomeInProgress: boolean; isQuittingForHandoff: boolean }
} {
  const events: string[] = []

  const flags = {
    isQuittingForHandoff: false,
    softRehomeInProgress: false,
    uninstallInFlight: false
  }

  const deps: DesktopUninstallExecutionDeps = {
    activeHermesRoot: 'C:\\hermes\\hermes-agent',
    disposeTerminals: () => events.push('disposeTerminals'),
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    execPath: 'C:\\Users\\x\\AppData\\Local\\Programs\\Hermes\\Hermes.exe',
    fileExists: () => true,
    findSystemPython: () => 'C:\\Python313\\python.exe',
    getVenvPython: () => 'C:\\hermes\\hermes-agent\\venv\\Scripts\\python.exe',
    hermesHome: 'C:\\hermes',
    isPackaged: true,
    isUninstallInFlight: () => flags.uninstallInFlight,
    isWindows: true,
    log: () => {},
    now: () => 12345,
    pid: 9001,
    platform: 'win32',
    releaseBackendLock: async () => {
      events.push('releaseBackendLock')

      return { unlocked: true }
    },
    restartBackend: () => events.push('restartBackend'),
    scheduleQuit: () => events.push('scheduleQuit'),
    setFlags: next => {
      flags.uninstallInFlight = next.uninstallInFlight
      flags.softRehomeInProgress = next.softRehomeInProgress
      flags.isQuittingForHandoff = next.isQuittingForHandoff
      events.push(`flags:${next.uninstallInFlight}:${next.softRehomeInProgress}:${next.isQuittingForHandoff}`)
    },
    spawnDetached: () => events.push('spawnDetached'),
    tempDir: () => 'C:\\Temp',
    venvRoot: 'C:\\hermes\\hermes-agent\\venv',
    writeScript: () => events.push('writeScript'),
    ...overrides
  }

  return { deps, events, flags }
}

test('executeDesktopUninstall disposes terminals before lock release and keeps handoff flags active on success', async () => {
  const { deps, events, flags } = makeUninstallDeps()
  const res = await executeDesktopUninstall('lite', deps)

  assert.equal(res.ok, true)
  assert.deepEqual(flags, {
    isQuittingForHandoff: true,
    softRehomeInProgress: true,
    uninstallInFlight: true
  })
  assert.deepEqual(events, [
    'flags:true:true:true',
    'disposeTerminals',
    'releaseBackendLock',
    'writeScript',
    'spawnDetached',
    'scheduleQuit'
  ])
})

test('executeDesktopUninstall aborts without writing script and rolls back flags when backend lock remains held', async () => {
  const { deps, events, flags } = makeUninstallDeps({
    releaseBackendLock: async () => {
      events.push('releaseBackendLock')

      return { unlocked: false }
    }
  })

  const res = await executeDesktopUninstall('full', deps)

  assert.equal(res.ok, false)

  if (!res.ok) {
    assert.equal(res.error, 'backend-locked')
  }

  assert.deepEqual(flags, {
    isQuittingForHandoff: false,
    softRehomeInProgress: false,
    uninstallInFlight: false
  })
  assert.equal(events.includes('writeScript'), false)
  assert.equal(events.includes('spawnDetached'), false)
  assert.equal(events.includes('scheduleQuit'), false)
  assert.equal(events.includes('restartBackend'), true)
})

test('executeDesktopUninstall rolls back flags on releaseBackendLock error or spawn error and rejects concurrent runs', async () => {
  const errCase = makeUninstallDeps({
    releaseBackendLock: async () => {
      throw new Error('boom')
    }
  })

  const errRes = await executeDesktopUninstall('gui', errCase.deps)

  assert.equal(errRes.ok, false)
  assert.deepEqual(errCase.flags, {
    isQuittingForHandoff: false,
    softRehomeInProgress: false,
    uninstallInFlight: false
  })
  assert.equal(errCase.events.includes('writeScript'), false)
  assert.equal(errCase.events.includes('restartBackend'), true)

  const spawnCase = makeUninstallDeps({
    spawnDetached: () => {
      throw new Error('ENOENT')
    }
  })

  const spawnRes = await executeDesktopUninstall('gui', spawnCase.deps)

  assert.equal(spawnRes.ok, false)
  assert.deepEqual(spawnCase.flags, {
    isQuittingForHandoff: false,
    softRehomeInProgress: false,
    uninstallInFlight: false
  })
  assert.equal(spawnCase.events.includes('scheduleQuit'), false)
  assert.equal(spawnCase.events.includes('restartBackend'), true)

  const busyCase = makeUninstallDeps()

  busyCase.flags.uninstallInFlight = true
  const busyRes = await executeDesktopUninstall('gui', busyCase.deps)

  assert.equal(busyRes.ok, false)

  if (!busyRes.ok) {
    assert.equal(busyRes.error, 'uninstall-in-progress')
  }

  assert.equal(busyCase.events.length, 0)
})

test.skipIf(process.platform !== 'win32')(
  'buildWindowsCleanupScript completes waitloop, executes uninstall, removes bundle, and self-deletes under detached stdio: ignore',
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-uninstall-detached-'))
    const hermesHome = path.join(tmpDir, 'hermes-home')
    const appPath = path.join(tmpDir, 'Hermes')
    const markerPath = path.join(hermesHome, 'uninstall-ran.txt')
    const scriptPath = path.join(tmpDir, 'hermes-uninstall-test.cmd')
    let waitChild: ReturnType<typeof spawn> | null = null

    try {
      fs.mkdirSync(hermesHome, { recursive: true })
      fs.mkdirSync(appPath, { recursive: true })
      fs.writeFileSync(path.join(appPath, 'Hermes.exe'), 'stub')

      waitChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)'], {
        stdio: 'ignore',
        windowsHide: true
      })

      assert.ok(waitChild.pid, 'expected short-lived child PID')

      const script = buildWindowsCleanupScript({
        agentRoot: tmpDir,
        appPath,
        desktopPid: waitChild.pid,
        hermesHome,
        pythonExe: process.execPath,
        pythonPath: null,
        uninstallArgs: [
          '-e',
          "require('node:fs').writeFileSync(require('node:path').join(process.env.HERMES_HOME,'uninstall-ran.txt'),'ok')"
        ]
      })

      fs.writeFileSync(scriptPath, script)

      const runner = process.env.ComSpec || 'cmd.exe'

      const detached = spawn(runner, ['/c', scriptPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      })

      detached.unref()

      const deadlineMs = Date.now() + 10_000
      let completed = false

      while (Date.now() < deadlineMs) {
        if (fs.existsSync(markerPath) && !fs.existsSync(appPath) && !fs.existsSync(scriptPath)) {
          completed = true

          break
        }

        await new Promise(resolve => setTimeout(resolve, 50))
      }

      assert.equal(completed, true, 'detached Windows cleanup script should complete without hanging')
      assert.equal(fs.readFileSync(markerPath, 'utf8'), 'ok')
      assert.equal(fs.existsSync(appPath), false)
      assert.equal(fs.existsSync(scriptPath), false)
    } finally {
      if (waitChild && !waitChild.killed) {
        try {
          waitChild.kill()
        } catch {
          void 0
        }
      }

      fs.rmSync(tmpDir, { force: true, recursive: true })
    }
  },
  15_000
)
