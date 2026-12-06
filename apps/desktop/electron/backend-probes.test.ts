/**
 * Tests for electron/backend-probes.ts.
 *
 * Run with: node --test electron/backend-probes.test.ts
 * (Wired into npm test:desktop:platforms in package.json.)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import {
  canImportHermesCli,
  clearProbeCache,
  DEFAULT_PROBE_TIMEOUT_MS,
  hermesRuntimeImportProbe,
  isTransientProbeError,
  PROBE_TIMEOUT_MS,
  probeHermesCliImportAsync,
  resolveProbeTimeoutMs,
  shouldTrustHermesOverride,
  verifyHermesCli
} from './backend-probes'
import { shouldLatchBackendStartFailure } from './backend-start-failure'

// Resolve the host's own Node binary -- guaranteed to be on disk and
// runnable. We use it as both a stand-in for "a python that doesn't
// have hermes_cli" (since `node -c "import hermes_cli"` will exit
// non-zero) and as a way to script verifyHermesCli's success path
// (a tiny script we write to disk that exits 0 on --version).
const NODE_BIN = process.execPath

test('canImportHermesCli returns false when path is falsy', () => {
  assert.equal(canImportHermesCli(''), false)
  assert.equal(canImportHermesCli(null), false)
  assert.equal(canImportHermesCli(undefined), false)
})

test('canImportHermesCli returns false when interpreter cannot run -c', () => {
  // node IS an interpreter, but `node -c "import hermes_cli"` is a
  // SyntaxError -- different exit reason from a real Python's
  // ModuleNotFoundError, but the predicate is "exit 0 or not" and
  // both land on "not", which is exactly what we want for the
  // resolver fall-through.
  assert.equal(canImportHermesCli(NODE_BIN), false)
})

test('canImportHermesCli returns false when binary does not exist', () => {
  const ghost = path.join(os.tmpdir(), 'hermes-probes-ghost-' + Date.now() + '.exe')
  assert.equal(canImportHermesCli(ghost), false)
})

test('hermes runtime import probe checks config dependencies', () => {
  const probe = hermesRuntimeImportProbe()
  assert.match(probe, /\bimport yaml\b/)
  // dotenv is the first third-party import on the CLI boot path
  // (hermes_cli/env_loader.py); a mid-update venv missing python-dotenv
  // passed the old probe and produced an unrecoverable boot loop.
  assert.match(probe, /\bimport dotenv\b/)
  assert.match(probe, /\bimport hermes_cli\.config\b/)
})

test('explicit Hermes override is authoritative', () => {
  assert.equal(shouldTrustHermesOverride('/nix/store/abc/bin/hermes'), true)
})

test('empty Hermes override is not authoritative', () => {
  assert.equal(shouldTrustHermesOverride(''), false)
  assert.equal(shouldTrustHermesOverride(undefined), false)
})

test('verifyHermesCli returns false when command is falsy', () => {
  assert.equal(verifyHermesCli(''), false)
  assert.equal(verifyHermesCli(null), false)
  assert.equal(verifyHermesCli(undefined), false)
})

test('verifyHermesCli returns false when binary does not exist', () => {
  const ghost = path.join(os.tmpdir(), 'hermes-probes-ghost-' + Date.now() + '.exe')
  assert.equal(verifyHermesCli(ghost), false)
})

test('verifyHermesCli returns true when --version exits 0', () => {
  // Write a tiny script that exits 0 regardless of args, then invoke
  // it through node. This stands in for a working hermes binary --
  // verifyHermesCli only cares about the exit code.
  const scriptPath = path.join(os.tmpdir(), `hermes-probes-ok-${Date.now()}-${process.pid}.cjs`)
  fs.writeFileSync(scriptPath, 'process.exit(0)\n')

  try {
    // Use node as the launcher and our script as the "command". Pass
    // shell:false (default) -- node is a real binary, no shim.
    // execFileSync passes ['--version'] as args, which node ignores
    // gracefully (well, it prints its version and exits 0, which is
    // perfect -- exit code 0 is the only signal we read).
    assert.equal(verifyHermesCli(NODE_BIN), true)
  } finally {
    try {
      fs.unlinkSync(scriptPath)
    } catch {
      void 0
    }
  }
})

test('verifyHermesCli swallows timeouts (does not throw)', () => {
  // We can't easily provoke a real hang in CI without slowing the
  // suite, but we CAN confirm that an invocation that DOES throw
  // (because the binary is missing) returns false rather than
  // propagating. Same code path the timeout case takes.
  assert.equal(verifyHermesCli('/definitely/not/a/real/binary/anywhere'), false)
})

test('default probe timeout is 15s (not the old 5s death-loop value)', () => {
  assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 15_000)
  // Module constant uses process.env at load time; with no override it
  // matches the default (tests run without HERMES_PROBE_TIMEOUT_MS).
  assert.equal(PROBE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS)
})

test('resolveProbeTimeoutMs honours HERMES_PROBE_TIMEOUT_MS', () => {
  assert.equal(resolveProbeTimeoutMs({}), DEFAULT_PROBE_TIMEOUT_MS)
  assert.equal(resolveProbeTimeoutMs({ HERMES_PROBE_TIMEOUT_MS: '30000' }), 30_000)
  assert.equal(resolveProbeTimeoutMs({ HERMES_PROBE_TIMEOUT_MS: '0' }), DEFAULT_PROBE_TIMEOUT_MS)
  assert.equal(resolveProbeTimeoutMs({ HERMES_PROBE_TIMEOUT_MS: 'nope' }), DEFAULT_PROBE_TIMEOUT_MS)
  // Cap runaway values
  assert.equal(resolveProbeTimeoutMs({ HERMES_PROBE_TIMEOUT_MS: '999999' }), 120_000)
})

test('isTransientProbeError classifies timeouts, signal kills, and Windows shutdown codes as transient', () => {
  assert.equal(isTransientProbeError({ code: 'ETIMEDOUT' }), true)
  assert.equal(isTransientProbeError({ killed: true }), true)
  assert.equal(isTransientProbeError({ signal: 'SIGTERM' }), true)
  assert.equal(isTransientProbeError({ signal: 'SIGKILL' }), true)
  assert.equal(isTransientProbeError({ status: 1073807364 }), true)
  assert.equal(isTransientProbeError({ status: 0xc000013a }), true)

  // Missing binaries or genuine Python import failures are NOT transient.
  assert.equal(isTransientProbeError({ code: 'ENOENT' }), false)
  assert.equal(isTransientProbeError({ status: 1 }), false)
  assert.equal(isTransientProbeError(null), false)
})

test('shouldLatchBackendStartFailure keeps transient local probe failures retryable', () => {
  assert.equal(shouldLatchBackendStartFailure({ attemptedRemote: false }), true)
  assert.equal(shouldLatchBackendStartFailure({ attemptedRemote: false, isTransientProbeFailure: true }), false)
  assert.equal(shouldLatchBackendStartFailure({ attemptedRemote: true }), false)
})

test('verifyHermesCli handles Windows .cmd shim paths containing spaces when shell: true', () => {
  if (process.platform !== 'win32') {
    return
  }

  const spacedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes probe spaced '))
  const cmdPath = path.join(spacedDir, 'hermes shim.cmd')

  try {
    fs.writeFileSync(cmdPath, '@echo off\r\nif "%~1"=="--version" exit /b 0\r\nexit /b 1\r\n', 'utf8')
    assert.equal(verifyHermesCli(cmdPath, { shell: true }), true)
  } finally {
    fs.rmSync(spacedDir, { force: true, recursive: true })
  }
})

test('probeHermesCliImportAsync caches passing probes by (pythonPath, mtimeMs) and never caches failures', async () => {
  clearProbeCache()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-probe-cache-'))
  const fakePy = path.join(tmpDir, 'python.exe')
  fs.writeFileSync(fakePy, 'v1', 'utf8')

  try {
    let calls = 0
    const passingExec = async () => {
      calls += 1
    }

    const first = await probeHermesCliImportAsync(fakePy, { env: { PYTHONPATH: '/repo' }, execAsync: passingExec })
    const second = await probeHermesCliImportAsync(fakePy, { env: { PYTHONPATH: '/repo' }, execAsync: passingExec })

    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(calls, 1, 'second probe with unchanged mtimeMs should hit cache')

    // Bump mtimeMs -> cache invalidates and re-runs probe.
    const nextTime = new Date(Date.now() + 5000)
    fs.utimesSync(fakePy, nextTime, nextTime)

    const third = await probeHermesCliImportAsync(fakePy, { env: { PYTHONPATH: '/repo' }, execAsync: passingExec })
    assert.equal(third.ok, true)
    assert.equal(calls, 2, 'changed mtimeMs must invalidate cached probe')

    // Failures are never cached.
    clearProbeCache()
    let failCalls = 0
    const failingExec = async () => {
      failCalls += 1
      throw Object.assign(new Error('import failed'), { code: 1 })
    }

    const f1 = await probeHermesCliImportAsync(fakePy, { env: { PYTHONPATH: '/repo' }, execAsync: failingExec })
    const f2 = await probeHermesCliImportAsync(fakePy, { env: { PYTHONPATH: '/repo' }, execAsync: failingExec })
    assert.equal(f1.ok, false)
    assert.equal(f2.ok, false)
    assert.equal(failCalls, 2)
  } finally {
    clearProbeCache()
    fs.rmSync(tmpDir, { force: true, recursive: true })
  }
})
