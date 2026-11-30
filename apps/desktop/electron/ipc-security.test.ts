import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import {
  buildSafeBackendApiUrl,
  createSingleFlightMap,
  dangerousWriteTargetBlockReason,
  renamePathForIpc,
  resolveSafeDefaultProjectDir,
  resolveTrashPathForIpc,
  resolveWritableTextPathForIpc,
  validateLinkTitleUrl,
  validateRenameBasename
} from './ipc-security'

test('validateLinkTitleUrl enforces public http/https URLs and blocks private/loopback/option injection', () => {
  assert.equal(validateLinkTitleUrl('https://example.com/article?id=1'), 'https://example.com/article?id=1')
  assert.equal(validateLinkTitleUrl('-K/etc/passwd'), null)
  assert.equal(validateLinkTitleUrl('file:///etc/passwd'), null)
  assert.equal(validateLinkTitleUrl('http://127.0.0.1:8080/secret'), null)
  assert.equal(validateLinkTitleUrl('http://169.254.169.254/latest/meta-data/'), null)
  assert.equal(validateLinkTitleUrl('http://[::1]/'), null)
  assert.equal(validateLinkTitleUrl('http://[::ffff:127.0.0.1]/'), null)
  assert.equal(validateLinkTitleUrl('https://user:pass@example.com/'), null)
})

test('buildSafeBackendApiUrl blocks origin escapes like @attacker.com or //attacker.com', () => {
  assert.equal(
    buildSafeBackendApiUrl('https://gw.example.com', '/api/sessions?limit=20'),
    'https://gw.example.com/api/sessions?limit=20'
  )
  assert.throws(() => buildSafeBackendApiUrl('https://gw.example.com', '@attacker.com/exfil'), /single "\/"/)
  assert.throws(() => buildSafeBackendApiUrl('https://gw.example.com', '//attacker.com/exfil'), /single "\/"/)
  assert.throws(() => buildSafeBackendApiUrl('https://gw.example.com', 'api/sessions'), /single "\/"/)
})

test('resolveWritableTextPathForIpc enforces allowed roots and blocks sensitive/hook/hermesHome targets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-write-root-'))
  const hermesHome = path.join(root, '.hermes-home')
  const project = path.join(root, 'project')
  const hooks = path.join(project, '.git', 'hooks')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-write-outside-'))

  fs.mkdirSync(hermesHome, { recursive: true })
  fs.mkdirSync(hooks, { recursive: true })

  try {
    const allowedFile = path.join(project, 'IDEA.md')
    const resolved = await resolveWritableTextPathForIpc(allowedFile, {
      allowedRoots: [project],
      hermesHome
    })
    assert.equal(resolved, await fs.promises.realpath(project) + path.sep + 'IDEA.md')

    await assert.rejects(
      resolveWritableTextPathForIpc(path.join(outside, 'evil.txt'), {
        allowedRoots: [project],
        hermesHome
      }),
      /outside allowed workspace roots/
    )

    await assert.rejects(
      resolveWritableTextPathForIpc(path.join(project, '.env'), {
        allowedRoots: [project],
        hermesHome
      }),
      /blocked/i
    )

    await assert.rejects(
      resolveWritableTextPathForIpc(path.join(hooks, 'pre-commit'), {
        allowedRoots: [project],
        hermesHome
      }),
      /Git hooks/
    )

    await assert.rejects(
      resolveWritableTextPathForIpc(path.join(hermesHome, 'config.yaml'), {
        allowedRoots: [root],
        hermesHome
      }),
      /HERMES_HOME/
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('renamePathForIpc supports case-only renames on win32/darwin and rejects ADS colons', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-rename-'))
  const src = path.join(dir, 'readme.md')
  fs.writeFileSync(src, '# hi\n', 'utf8')

  try {
    assert.throws(() => validateRenameBasename('file.txt:ads', 'win32'), /Invalid rename/)
    assert.throws(() => validateRenameBasename('CON', 'win32'), /Invalid rename/)

    const res = await renamePathForIpc(src, 'README.md', { platform: process.platform === 'darwin' ? 'darwin' : 'win32' })
    assert.equal(res.path, path.join(path.resolve(dir), 'README.md'))
    assert.equal(fs.readdirSync(dir).includes('README.md'), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('createSingleFlightMap coalesces concurrent calls per key', async () => {
  const singleFlight = createSingleFlightMap<string>()
  let calls = 0

  const runRefresh = () =>
    singleFlight.run('https://gw.example.com', async () => {
      calls += 1
      await new Promise(resolve => setTimeout(resolve, 20))

      return `token-${calls}`
    })

  const [a, b, c] = await Promise.all([runRefresh(), runRefresh(), runRefresh()])
  assert.equal(calls, 1)
  assert.equal(a, 'token-1')
  assert.equal(b, 'token-1')
  assert.equal(c, 'token-1')

  const next = await runRefresh()
  assert.equal(calls, 2)
  assert.equal(next, 'token-2')
})

test('dangerousWriteTargetBlockReason strips NTFS ADS suffixes and trailing dots/spaces', () => {
  assert.ok(dangerousWriteTargetBlockReason('C:\\proj\\.env::$DATA', { platform: 'win32' }))
  assert.ok(dangerousWriteTargetBlockReason('C:\\proj\\.npmrc. ', { platform: 'win32' }))
  assert.ok(dangerousWriteTargetBlockReason('C:\\Users\\me\\.hermes\\state.db', { platform: 'win32' }))
})

test('resolveSafeDefaultProjectDir rejects UNC paths, ADS, and filesystem roots', () => {
  assert.throws(() => resolveSafeDefaultProjectDir('\\\\attacker\\share\\proj', { platform: 'win32' }), /UNC|blocked|root/i)
  assert.throws(() => resolveSafeDefaultProjectDir('C:\\', { platform: 'win32' }), /filesystem root/i)
  assert.throws(() => resolveSafeDefaultProjectDir('C:\\proj:ads', { platform: 'win32' }), /alternate data stream/i)
  assert.equal(
    resolveSafeDefaultProjectDir('C:\\Users\\alice\\projects', { platform: 'win32' }),
    path.normalize('C:\\Users\\alice\\projects')
  )
})

test('resolveTrashPathForIpc and renamePathForIpc enforce allowedRoots and block sensitive roots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-trash-rename-'))
  const hermesHome = path.join(root, '.hermes-home')
  const project = path.join(root, 'project')
  const hooks = path.join(project, '.git', 'hooks')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-trash-outside-'))

  fs.mkdirSync(hermesHome, { recursive: true })
  fs.mkdirSync(hooks, { recursive: true })

  const okFile = path.join(project, 'notes.txt')
  const hookSample = path.join(hooks, 'pre-commit.sample')
  const hermesFile = path.join(hermesHome, 'state.db')
  const outsideFile = path.join(outside, 'other.txt')

  fs.writeFileSync(okFile, 'ok\n', 'utf8')
  fs.writeFileSync(hookSample, '#!/bin/sh\n', 'utf8')
  fs.writeFileSync(hermesFile, 'db', 'utf8')
  fs.writeFileSync(outsideFile, 'out', 'utf8')

  try {
    const resolvedTrash = await resolveTrashPathForIpc(okFile, {
      allowedRoots: [project],
      hermesHome
    })
    assert.equal(resolvedTrash, await fs.promises.realpath(okFile))

    await assert.rejects(
      resolveTrashPathForIpc(hermesFile, { allowedRoots: [root], hermesHome }),
      /protected Hermes|HERMES_HOME/i
    )
    await assert.rejects(
      resolveTrashPathForIpc(outsideFile, { allowedRoots: [project], hermesHome }),
      /outside allowed workspace roots/
    )
    await assert.rejects(
      resolveTrashPathForIpc('\\\\attacker\\share\\a.txt', { allowedRoots: [project], hermesHome }),
      /UNC/i
    )

    // Renaming a .git/hooks sample to an active hook must be blocked.
    await assert.rejects(
      renamePathForIpc(hookSample, 'pre-commit', { allowedRoots: [project], hermesHome }),
      /Git hooks/
    )
    await assert.rejects(
      renamePathForIpc(outsideFile, 'moved.txt', { allowedRoots: [project], hermesHome }),
      /outside allowed workspace roots/
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
