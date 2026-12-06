import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, test, vi } from 'vitest'

import {
  fileDiffVsHead,
  gitFor,
  repoStatus,
  resolveRenamePath,
  REVIEW_DIFF_MAX_CHARS,
  REVIEW_FILE_CAP,
  reviewCommit,
  reviewDiff,
  reviewList,
  reviewPush,
  reviewRevert,
  reviewRevParse,
  reviewStage,
  reviewUnstage
} from './git-review-ops'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true })
  }
})

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-desktop-git-status-'))

  tempDirs.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'hermes-test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Hermes Test'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'tracked\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'initial'], { cwd: dir })

  return dir
}

test('resolveRenamePath: plain path is unchanged', () => {
  assert.equal(resolveRenamePath('src/a.ts'), 'src/a.ts')
})

test('gitFor accepts an internally resolved git binary path containing spaces', () => {
  assert.doesNotThrow(() => gitFor(process.cwd(), 'C:\\Program Files\\Git\\cmd\\git.exe'))
})

test('gitFor runs git through a spaced binary path', async () => {
  if (process.platform !== 'win32') {
    return
  }

  const gitBin = path.join(process.env.ProgramFiles || String.raw`C:\Program Files`, 'Git', 'cmd', 'git.exe')

  if (!fs.existsSync(gitBin)) {
    return
  }

  const repo = makeRepo()

  fs.writeFileSync(path.join(repo, 'changed.txt'), 'review me\n')

  const status = await gitFor(repo, gitBin).status()

  assert.equal(status.not_added.includes('changed.txt'), true)
})

test('resolveRenamePath: simple rename resolves to the new path', () => {
  assert.equal(resolveRenamePath('old.ts => new.ts'), 'new.ts')
})

test('resolveRenamePath: brace rename resolves to the new path', () => {
  assert.equal(resolveRenamePath('src/{old => new}/file.ts'), 'src/new/file.ts')
})

test('resolveRenamePath: brace rename collapsing a segment', () => {
  assert.equal(resolveRenamePath('src/{lib => }/file.ts'), 'src/file.ts')
})

test('repoStatus reports an untracked directory without recursively listing its contents', async () => {
  const dir = makeRepo()
  const nested = path.join(dir, 'generated', 'deep')

  fs.mkdirSync(nested, { recursive: true })
  fs.writeFileSync(path.join(nested, 'large-output.txt'), 'generated\n')

  const status = await repoStatus(dir, 'git')

  assert.ok(status)
  assert.equal(status.untracked, 1)
  assert.equal(status.changed, 1)
  assert.deepEqual(
    status.files.map(file => file.path),
    ['generated/']
  )
})

test('reviewList reports an untracked directory without recursively listing its contents', async () => {
  const dir = makeRepo()
  const nested = path.join(dir, 'browser-profile', 'Default', 'Cache')

  fs.mkdirSync(nested, { recursive: true })

  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(path.join(nested, `cache-${i}.bin`), 'generated\n')
  }

  const result = await reviewList(dir, 'uncommitted', null, 'git')

  assert.deepEqual(
    result.files.map(file => file.path),
    ['browser-profile/']
  )
})

test('reviewList caps the file payload returned to the renderer', async () => {
  const dir = makeRepo()

  for (let i = 0; i < REVIEW_FILE_CAP + 10; i++) {
    fs.writeFileSync(path.join(dir, `untracked-${String(i).padStart(4, '0')}.txt`), 'generated\n')
  }

  const result = await reviewList(dir, 'uncommitted', null, 'git')

  assert.equal(result.files.length, REVIEW_FILE_CAP)
}, 20_000)

test('reviewList and reviewDiff reject flag-injecting baseRef values', async () => {
  const dir = makeRepo()

  const listResult = await reviewList(dir, 'lastTurn', '--output=C:/evil.txt', 'git')
  assert.deepEqual(listResult, { files: [], base: null })

  await assert.rejects(
    reviewDiff(dir, 'tracked.txt', 'lastTurn', '--output=C:/evil.txt', false, 'git'),
    /must not start with "-"/
  )
})

test('gitFor accepts Chinese/non-ASCII binary paths without throwing or spamming console.warn', () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

  try {
    assert.doesNotThrow(() => gitFor(process.cwd(), 'C:\\Users\\张三\\AppData\\Local\\hermes\\git\\cmd\\git.exe'))
    assert.doesNotThrow(() => gitFor(process.cwd(), 'C:\\Program Files (x86)\\Git\\cmd\\git.exe'))
    assert.equal(warnSpy.mock.calls.length, 0)
  } finally {
    warnSpy.mockRestore()
  }
})

test('reviewList and repoStatus handle Chinese filenames with core.quotepath=false and subdirectory cwd', async () => {
  const dir = makeRepo()
  const sub = path.join(dir, 'packages', 'sub')
  const chineseRel = '中文文件.txt'

  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(dir, chineseRel), '第一行\n第二行\n', 'utf8')
  execFileSync('git', ['add', chineseRel], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'add chinese'], { cwd: dir })

  fs.writeFileSync(path.join(dir, chineseRel), '第一行\n第二行\n第三行\n第四行\n', 'utf8')

  const list = await reviewList(sub, 'uncommitted', null, 'git')
  assert.ok(list.repoRoot)
  assert.equal(fs.realpathSync(list.repoRoot), fs.realpathSync(dir))
  const entry = list.files.find(f => f.path === chineseRel)
  assert.ok(entry, 'expected unescaped Chinese filename in reviewList')
  assert.equal(entry.added, 2)

  const status = await repoStatus(sub, 'git')
  assert.ok(status?.repoRoot)
  assert.equal(fs.realpathSync(status.repoRoot), fs.realpathSync(dir))
  assert.equal(status.added, 2)
})

test('reviewRevert removes staged new files and reviewUnstage handles unborn HEAD', async () => {
  const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-unborn-'))
  tempDirs.push(unborn)
  execFileSync('git', ['init', '-q'], { cwd: unborn })

  const freshFile = path.join(unborn, 'new.txt')
  fs.writeFileSync(freshFile, 'hello\n', 'utf8')
  await reviewStage(unborn, 'new.txt', 'git')
  await reviewUnstage(unborn, 'new.txt', 'git')

  let status = await repoStatus(unborn, 'git')
  assert.equal(status?.staged, 0)
  assert.equal(status?.untracked, 1)

  await reviewStage(unborn, 'new.txt', 'git')
  await reviewRevert(unborn, 'new.txt', 'git')
  assert.equal(fs.existsSync(freshFile), false)

  const dir = makeRepo()
  const stagedNew = path.join(dir, 'added.txt')
  fs.writeFileSync(stagedNew, 'brand new\n', 'utf8')
  await reviewStage(dir, 'added.txt', 'git')
  await reviewRevert(dir, 'added.txt', 'git')
  assert.equal(fs.existsSync(stagedNew), false)

  status = await repoStatus(dir, 'git')
  assert.equal(status?.changed, 0)
})

test('reviewCommit does not stage unrelated unstaged files when only a rename is staged', async () => {
  const dir = makeRepo()
  execFileSync('git', ['mv', 'tracked.txt', 'renamed.txt'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'untracked-extra.txt'), 'leave me alone\n', 'utf8')

  await reviewCommit(dir, 'rename only', false, 'git')

  const status = await repoStatus(dir, 'git')
  assert.equal(status?.untracked, 1)
  assert.equal(
    status?.files.some(f => f.path === 'untracked-extra.txt'),
    true
  )
})

test('reviewPush rejects detached HEAD explicitly and reviewDiff caps output past 2MB', async () => {
  const dir = makeRepo()
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  execFileSync('git', ['checkout', '-q', '--detach', headSha], { cwd: dir })

  await assert.rejects(reviewPush(dir, 'git'), /detached HEAD/i)

  const big = 'a'.repeat(120) + '\n'
  fs.writeFileSync(path.join(dir, 'tracked.txt'), big.repeat(20_000), 'utf8')
  const diff = await reviewDiff(dir, 'tracked.txt', 'uncommitted', null, false, 'git')
  assert.ok(diff.length <= REVIEW_DIFF_MAX_CHARS + 200)
  assert.match(diff, /diff truncated/i)
})

test('reviewDiff and fileDiffVsHead block arbitrary/UNC/ADS/sensitive paths while allowing normal untracked files', async () => {
  const dir = makeRepo()
  const outsideFile = path.join(os.tmpdir(), `hermes-outside-${Date.now()}.txt`)
  fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE\n', 'utf8')
  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=super-secret\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'id_rsa'), 'PRIVATE KEY\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'safe untracked line\n', 'utf8')

  try {
    // Absolute path outside repo must be blocked (never passed to git diff --no-index).
    await assert.rejects(reviewDiff(dir, outsideFile, 'uncommitted', null, false, 'git'), /blocked/i)
    await assert.rejects(fileDiffVsHead(dir, outsideFile, 'git'), /blocked/i)

    // Path traversal, UNC, and NTFS ADS must be blocked.
    await assert.rejects(reviewDiff(dir, '../outside.txt', 'uncommitted', null, false, 'git'), /blocked/i)
    await assert.rejects(reviewDiff(dir, '\\\\attacker\\share\\secret.txt', 'uncommitted', null, false, 'git'), /UNC/i)
    await assert.rejects(reviewDiff(dir, 'tracked.txt::$DATA', 'uncommitted', null, false, 'git'), /alternate data/i)

    // Untracked sensitive files inside repo must be blocked.
    await assert.rejects(reviewDiff(dir, '.env', 'uncommitted', null, false, 'git'), /sensitive/i)
    await assert.rejects(fileDiffVsHead(dir, '.env', 'git'), /sensitive/i)
    await assert.rejects(reviewDiff(dir, 'id_rsa', 'uncommitted', null, false, 'git'), /sensitive/i)

    // Normal untracked file inside repo still produces a synthetic all-add diff.
    const okDiff = await reviewDiff(dir, 'notes.txt', 'uncommitted', null, false, 'git')
    assert.match(okDiff, /\+safe untracked line/)
    const okHeadDiff = await fileDiffVsHead(dir, 'notes.txt', 'git')
    assert.match(okHeadDiff, /\+safe untracked line/)
  } finally {
    fs.rmSync(outsideFile, { force: true })
  }
})

test('mutating git review ops enforce allowedRoots and hermesHome guards, and reviewRevParse validates ref', async () => {
  const dir = makeRepo()
  const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-allowed-root-'))
  tempDirs.push(allowedDir)

  // Outside allowedRoots -> rejected for all mutating review ops.
  const outOfScopeGuard = { allowedRoots: [allowedDir], hermesHome: null, userData: null }
  await assert.rejects(reviewStage(dir, null, 'git', outOfScopeGuard), /outside allowed workspace roots/i)
  await assert.rejects(reviewUnstage(dir, null, 'git', outOfScopeGuard), /outside allowed workspace roots/i)
  await assert.rejects(reviewRevert(dir, null, 'git', outOfScopeGuard), /outside allowed workspace roots/i)
  await assert.rejects(reviewCommit(dir, 'msg', false, 'git', outOfScopeGuard), /outside allowed workspace roots/i)
  await assert.rejects(reviewPush(dir, 'git', outOfScopeGuard), /outside allowed workspace roots/i)

  // Inside HERMES_HOME (e.g. ACTIVE_HERMES_ROOT) -> rejected even if allowedRoots contains it.
  const hermesHomeGuard = { allowedRoots: [dir], hermesHome: dir, userData: null }
  await assert.rejects(reviewRevert(dir, null, 'git', hermesHomeGuard), /HERMES_HOME/i)

  // reviewRevParse rejects flag-injecting refs while resolving valid HEAD.
  await assert.rejects(reviewRevParse(dir, '--show-toplevel', 'git'), /must not start with "-"/i)
  const headSha = await reviewRevParse(dir, 'HEAD', 'git')
  assert.match(String(headSha), /^[0-9a-f]{40}$/)
})
