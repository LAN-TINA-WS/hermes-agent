import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { acquireSingleInstanceOrExit } from './single-instance'
import {
  decideWindowsSandboxLaunch,
  grantAllApplicationPackagesAcl,
  readSandboxMarker,
  shouldAttemptAclRepair,
  writeSandboxMarker
} from './windows-sandbox-fallback'

test('acquireSingleInstanceOrExit applies userDataOverride before requesting lock', () => {
  const calls: string[] = []
  const createdDirs: string[] = []

  const gotLock = acquireSingleInstanceOrExit({
    exit: code => {
      calls.push(`exit:${code}`)
    },
    mkdirSync: (dir, opts) => {
      createdDirs.push(dir)
      calls.push(`mkdir:${opts.recursive}`)
    },
    requestSingleInstanceLock: () => {
      calls.push('lock')

      return true
    },
    resolvePath: target => `/resolved/${target}`,
    setUserDataPath: target => {
      calls.push(`setUserData:${target}`)
    },
    userDataOverride: 'custom-profile'
  })

  assert.equal(gotLock, true)
  assert.deepEqual(createdDirs, ['/resolved/custom-profile'])
  assert.deepEqual(calls, ['mkdir:true', 'setUserData:/resolved/custom-profile', 'lock'])
})

test('acquireSingleInstanceOrExit calls exit(0) on lock miss and returns false', () => {
  const exitCodes: number[] = []

  const gotLock = acquireSingleInstanceOrExit({
    exit: code => {
      exitCodes.push(code)
    },
    requestSingleInstanceLock: () => false,
    setUserDataPath: () => {
      throw new Error('should not set userData when no override')
    }
  })

  assert.equal(gotLock, false)
  assert.deepEqual(exitCodes, [0])
})

test('gating Windows sandbox recovery on single-instance lock preserves ok marker across repeated lock misses', () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-single-instance-'))

  try {
    writeSandboxMarker(userDataDir, { state: 'ok' })

    let icaclsCalls = 0

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const gotLock = acquireSingleInstanceOrExit({
        exit: () => {},
        requestSingleInstanceLock: () => false,
        setUserDataPath: () => {}
      })

      if (gotLock) {
        const prior = readSandboxMarker(userDataDir)

        if (shouldAttemptAclRepair(prior)) {
          grantAllApplicationPackagesAcl('C:\\Program Files\\Hermes', {
            execFileSync: () => {
              icaclsCalls += 1

              return Buffer.from('')
            },
            platform: 'win32'
          })
        }

        const decision = decideWindowsSandboxLaunch({
          appVersion: '0.20.0',
          argv: [],
          env: {},
          marker: prior,
          platform: 'win32'
        })

        writeSandboxMarker(userDataDir, decision.nextMarker)
      }
    }

    assert.equal(icaclsCalls, 0)
    assert.deepEqual(readSandboxMarker(userDataDir), { state: 'ok' })
  } finally {
    fs.rmSync(userDataDir, { force: true, recursive: true })
  }
})
