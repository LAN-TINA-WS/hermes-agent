import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  type BackendChildLike,
  isAnyVenvExecutableLocked,
  releaseBackendLockWithDeps,
  venvLockTargetPaths
} from './backend-lock'

test('venvLockTargetPaths checks both python.exe and hermes.exe on Windows', () => {
  assert.deepEqual(venvLockTargetPaths('C:\\Hermes\\hermes-agent', true), [
    'C:\\Hermes\\hermes-agent\\venv\\Scripts\\python.exe',
    'C:\\Hermes\\hermes-agent\\venv\\Scripts\\hermes.exe'
  ])
  assert.deepEqual(venvLockTargetPaths('/opt/hermes', false), ['/opt/hermes/venv/bin/hermes'])
})

test('isAnyVenvExecutableLocked returns true when only python.exe is locked', () => {
  const locked = isAnyVenvExecutableLocked('C:\\Hermes\\hermes-agent', {
    isWindows: true,
    openSync: filePath => {
      if (filePath.endsWith('python.exe')) {
        const err = new Error('EBUSY') as NodeJS.ErrnoException

        err.code = 'EBUSY'
        throw err
      }

      const enoent = new Error('ENOENT') as NodeJS.ErrnoException

      enoent.code = 'ENOENT'
      throw enoent
    }
  })

  assert.equal(locked, true)
})

test('isAnyVenvExecutableLocked returns false when both executables are unlocked or ENOENT', () => {
  const closedFds: number[] = []

  const locked = isAnyVenvExecutableLocked('C:\\Hermes\\hermes-agent', {
    closeSync: fd => closedFds.push(fd),
    isWindows: true,
    openSync: filePath => {
      if (filePath.endsWith('python.exe')) {
        return 17
      }

      const enoent = new Error('ENOENT') as NodeJS.ErrnoException

      enoent.code = 'ENOENT'
      throw enoent
    }
  })

  assert.equal(locked, false)
  assert.deepEqual(closedFds, [17])
})

test('releaseBackendLockWithDeps captures pool children before stopAllPoolBackends and awaits waitForBackendExit', async () => {
  const events: string[] = []

  let poolEntries: BackendChildLike[] = [
    {
      kill: () => {
        events.push('pool1:kill')

        return true
      },
      pid: 201
    },
    {
      kill: () => {
        events.push('pool2:kill')

        return true
      },
      pid: 202
    }
  ]

  let primary: BackendChildLike | null = {
    kill: sig => {
      events.push(`primary:${sig}`)

      return true
    },
    killed: false,
    pid: 101
  }

  let pythonLocked = true
  let polls = 0

  const res = await releaseBackendLockWithDeps('C:\\Hermes\\hermes-agent', 'uninstall', {
    forceKillProcessTree: pid => events.push(`taskkill:${pid}`),
    getPoolProcesses: () => poolEntries,
    getPrimaryProcess: () => primary,
    invalidatePrimary: () => {
      events.push('invalidatePrimary')
      primary = null
    },
    isWindows: true,
    now: () => polls * 100,
    openSync: filePath => {
      if (filePath.endsWith('python.exe') && pythonLocked) {
        const err = new Error('EBUSY') as NodeJS.ErrnoException

        err.code = 'EBUSY'
        throw err
      }

      return 1
    },
    closeSync: () => {},
    pollMs: 1,
    sleep: async () => {
      polls += 1
      pythonLocked = false
    },
    stopAllPoolBackends: () => {
      events.push('stopAllPoolBackends')
      poolEntries = []
    },
    waitForBackendExit: async child => {
      events.push(`waitExit:${child.pid}`)
    }
  })

  assert.deepEqual(res, { unlocked: true })
  assert.equal(events.includes('waitExit:101'), true)
  assert.equal(events.includes('waitExit:201'), true)
  assert.equal(events.includes('waitExit:202'), true)
  assert.equal(events.indexOf('invalidatePrimary') < events.indexOf('stopAllPoolBackends'), true)
  assert.equal(events.indexOf('taskkill:101') < events.indexOf('primary:SIGTERM'), true)
  assert.equal(events.indexOf('taskkill:201') < events.indexOf('stopAllPoolBackends'), true)
  assert.equal(events.indexOf('taskkill:202') < events.indexOf('stopAllPoolBackends'), true)
})

test('releaseBackendLockWithDeps returns unlocked: false when timeout expires with python.exe locked', async () => {
  let clock = 0

  const res = await releaseBackendLockWithDeps('C:\\Hermes\\hermes-agent', 'updates', {
    forceKillProcessTree: () => {},
    getPoolProcesses: () => [],
    getPrimaryProcess: () => null,
    isWindows: true,
    now: () => clock,
    openSync: filePath => {
      if (filePath.endsWith('python.exe')) {
        const err = new Error('EPERM') as NodeJS.ErrnoException

        err.code = 'EPERM'
        throw err
      }

      return 1
    },
    closeSync: () => {},
    pollMs: 300,
    sleep: async ms => {
      clock += ms
    },
    stopAllPoolBackends: () => {},
    timeoutMs: 900,
    waitForBackendExit: async () => {}
  })

  assert.deepEqual(res, { unlocked: false })
})

test('releaseBackendLockWithDeps probes at least once when timeoutMs is 0 or negative', async () => {
  let unlockedProbes = 0

  const unlockedRes = await releaseBackendLockWithDeps('C:\\Hermes\\hermes-agent', 'updates', {
    closeSync: () => {},
    forceKillProcessTree: () => {},
    getPoolProcesses: () => [],
    getPrimaryProcess: () => null,
    isWindows: true,
    now: () => 1000,
    openSync: () => {
      unlockedProbes += 1

      return 1
    },
    stopAllPoolBackends: () => {},
    timeoutMs: 0,
    waitForBackendExit: async () => {}
  })

  assert.deepEqual(unlockedRes, { unlocked: true })
  assert.ok(unlockedProbes >= 1)

  let lockedProbes = 0
  let sleepCalls = 0

  const lockedRes = await releaseBackendLockWithDeps('C:\\Hermes\\hermes-agent', 'updates', {
    closeSync: () => {},
    forceKillProcessTree: () => {},
    getPoolProcesses: () => [],
    getPrimaryProcess: () => null,
    isWindows: true,
    now: () => 1000,
    openSync: () => {
      lockedProbes += 1
      const err = new Error('EBUSY') as NodeJS.ErrnoException

      err.code = 'EBUSY'
      throw err
    },
    sleep: async () => {
      sleepCalls += 1
    },
    stopAllPoolBackends: () => {},
    timeoutMs: -1,
    waitForBackendExit: async () => {}
  })

  assert.deepEqual(lockedRes, { unlocked: false })
  assert.equal(lockedProbes, 1)
  assert.equal(sleepCalls, 0)
})
