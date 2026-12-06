import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  expandWindowsEnvRefs,
  parseRegQueryValue,
  readWindowsUserEnvVar,
  readWindowsUserEnvVarAsync
} from './windows-user-env'

// ── parseRegQueryValue ─────────────────────────────────────────────────────

test('parseRegQueryValue extracts a REG_SZ value', () => {
  const out = ['', 'HKEY_CURRENT_USER\\Environment', '    HERMES_HOME    REG_SZ    F:\\Hermes\\data', ''].join('\r\n')
  assert.equal(parseRegQueryValue(out, 'HERMES_HOME'), 'F:\\Hermes\\data')
})

test('parseRegQueryValue matches the name case-insensitively', () => {
  const out = 'HKEY_CURRENT_USER\\Environment\r\n    Hermes_Home    REG_EXPAND_SZ    %USERPROFILE%\\h\r\n'
  assert.equal(parseRegQueryValue(out, 'HERMES_HOME'), '%USERPROFILE%\\h')
})

test('parseRegQueryValue preserves spaces inside the value', () => {
  const out = '    HERMES_HOME    REG_SZ    C:\\Program Files\\Hermes\r\n'
  assert.equal(parseRegQueryValue(out, 'HERMES_HOME'), 'C:\\Program Files\\Hermes')
})

test('parseRegQueryValue returns null when the value line is absent', () => {
  const out = 'HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    C:\\x\r\n'
  assert.equal(parseRegQueryValue(out, 'HERMES_HOME'), null)
  assert.equal(parseRegQueryValue('', 'HERMES_HOME'), null)
  assert.equal(parseRegQueryValue('garbage', 'HERMES_HOME'), null)
})

// ── expandWindowsEnvRefs ───────────────────────────────────────────────────

test('expandWindowsEnvRefs expands %VAR% case-insensitively', () => {
  assert.equal(expandWindowsEnvRefs('%UserProfile%\\h', { USERPROFILE: 'C:\\Users\\jeff' }), 'C:\\Users\\jeff\\h')
})

test('expandWindowsEnvRefs leaves literal paths and unknown refs intact', () => {
  assert.equal(expandWindowsEnvRefs('F:\\Hermes\\data', {}), 'F:\\Hermes\\data')
  assert.equal(expandWindowsEnvRefs('%NOPE%\\x', {}), '%NOPE%\\x')
})

// ── readWindowsUserEnvVar ──────────────────────────────────────────────────

test('readWindowsUserEnvVar returns null off Windows without spawning', () => {
  let spawned = false

  const exec = () => {
    spawned = true

    return ''
  }

  assert.equal(readWindowsUserEnvVar('HERMES_HOME', { platform: 'linux', exec }), null)
  assert.equal(spawned, false)
})

test('readWindowsUserEnvVar uses fast direct reg.exe without spawning cmd.exe for ASCII values', () => {
  const calls = []

  const exec = (cmd, args) => {
    calls.push([cmd, args])

    return Buffer.from(
      'HKEY_CURRENT_USER\\Environment\r\n    HERMES_HOME    REG_EXPAND_SZ    %DRIVE%\\Hermes\\data\r\n'
    )
  }

  const value = readWindowsUserEnvVar('HERMES_HOME', {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', DRIVE: 'F:' },
    exec
  })

  assert.equal(value, 'F:\\Hermes\\data')
  assert.deepEqual(calls, [['reg.exe', ['query', 'HKCU\\Environment', '/v', 'HERMES_HOME']]])
})

test('readWindowsUserEnvVar falls back to chcp 65001 only when direct reg.exe returns non-ASCII OEM bytes', () => {
  const calls = []

  const exec = (cmd, args) => {
    calls.push([cmd, args])

    if (cmd === 'reg.exe') {
      // Simulate non-ASCII CP936/GBK OEM bytes returned by direct reg.exe
      return Buffer.concat([
        Buffer.from('HKEY_CURRENT_USER\\Environment\r\n    HERMES_HOME    REG_EXPAND_SZ    %DRIVE%\\Hermes\\'),
        Buffer.from([0xd3, 0xc3, 0xbb, 0xa7]),
        Buffer.from('\r\n')
      ])
    }

    return 'HKEY_CURRENT_USER\\Environment\r\n    HERMES_HOME    REG_EXPAND_SZ    %DRIVE%\\Hermes\\用户\r\n'
  }

  const value = readWindowsUserEnvVar('HERMES_HOME', {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', DRIVE: 'F:' },
    exec
  })

  assert.equal(value, 'F:\\Hermes\\用户')
  assert.deepEqual(calls, [
    ['reg.exe', ['query', 'HKCU\\Environment', '/v', 'HERMES_HOME']],
    [
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', 'chcp 65001 >nul && reg query HKCU\\Environment /v HERMES_HOME']
    ]
  ])
})

test('readWindowsUserEnvVar bypasses cmd.exe for unsafe variable names (no shell injection)', () => {
  const calls = []

  const exec = (cmd, args) => {
    calls.push([cmd, args])

    return Buffer.from([0x80, 0x81])
  }

  assert.equal(readWindowsUserEnvVar('HERMES_HOME & calc', { platform: 'win32', exec }), null)
  assert.deepEqual(calls, [['reg.exe', ['query', 'HKCU\\Environment', '/v', 'HERMES_HOME & calc']]])
})

test('readWindowsUserEnvVarAsync reads direct reg.exe asynchronously without cmd.exe', async () => {
  const calls = []

  const execAsync = async (cmd, args) => {
    calls.push([cmd, args])

    return Buffer.from('HKEY_CURRENT_USER\\Environment\r\n    HERMES_HOME    REG_SZ    D:\\Hermes\r\n')
  }

  const value = await readWindowsUserEnvVarAsync('HERMES_HOME', {
    platform: 'win32',
    env: {},
    execAsync
  })

  assert.equal(value, 'D:\\Hermes')
  assert.deepEqual(calls, [['reg.exe', ['query', 'HKCU\\Environment', '/v', 'HERMES_HOME']]])
})

test('readWindowsUserEnvVar returns null when reg exits non-zero (value missing)', () => {
  const exec = () => {
    throw new Error('reg exited 1')
  }

  assert.equal(readWindowsUserEnvVar('HERMES_HOME', { platform: 'win32', exec }), null)
})

test('readWindowsUserEnvVar returns null for an empty value', () => {
  const exec = () => '    HERMES_HOME    REG_SZ    \r\n'
  assert.equal(readWindowsUserEnvVar('HERMES_HOME', { platform: 'win32', exec }), null)
})
