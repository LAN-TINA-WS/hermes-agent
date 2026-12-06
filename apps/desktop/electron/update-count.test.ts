import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import {
  evaluateGitUpdateCheck,
  isGitCheckoutAsync,
  isGitCheckoutSync,
  parseCommitCount,
  parseDesktopUpdateBranch,
  pickGitUpdateRoot,
  preflightStateDbAsync,
  resolveBehindCount,
  resolveUpdateTargetRef,
  type RunGitFn,
  shouldCountCommits
} from './update-count'

// FAIL-BEFORE: pre-fix the function did `Number.parseInt(countStr) || 0`
// unconditionally, so a shallow checkout with no merge-base surfaced the bogus
// rev-list count (e.g. 12104). This asserts the new shallow/no-merge-base branch.
test('shallow checkout with no merge-base does NOT trust the bogus rev-list count', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '12104',
      currentSha: 'aaa',
      targetSha: 'bbb',
      isShallow: true,
      hasMergeBase: false
    }),
    1
  )
})

test('shallow checkout with no merge-base but identical SHA reports up-to-date', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '12104',
      currentSha: 'abc',
      targetSha: 'abc',
      isShallow: true,
      hasMergeBase: false
    }),
    0
  )
})

test('shallow checkout WITH a merge-base keeps the exact count (reliable)', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '3',
      currentSha: 'aaa',
      targetSha: 'bbb',
      isShallow: true,
      hasMergeBase: true
    }),
    3
  )
})

test('full (non-shallow) clone keeps the exact count path unchanged', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '7',
      currentSha: 'aaa',
      targetSha: 'bbb',
      isShallow: false,
      hasMergeBase: true
    }),
    7
  )
})

test('up-to-date full clone reports 0', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '0',
      currentSha: 'x',
      targetSha: 'x',
      isShallow: false,
      hasMergeBase: true
    }),
    0
  )
})

test('non-numeric count falls back to 0 (defensive, unchanged behaviour)', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '',
      currentSha: 'aaa',
      targetSha: 'bbb',
      isShallow: false,
      hasMergeBase: true
    }),
    0
  )
})

// shouldCountCommits gates the expensive `rev-list --count` in checkUpdates().
// FAIL-BEFORE: in the shallow + no-merge-base case the caller ran rev-list
// unconditionally and discarded the bogus result; this predicate lets the
// caller SKIP the whole-ancestry enumeration in exactly that case (#51922).
test('shallow checkout with no merge-base SKIPS the rev-list count', () => {
  assert.equal(shouldCountCommits({ isShallow: true, hasMergeBase: false }), false)
})

test('shallow checkout WITH a merge-base still runs the count', () => {
  assert.equal(shouldCountCommits({ isShallow: true, hasMergeBase: true }), true)
})

test('full (non-shallow) clone always runs the count', () => {
  assert.equal(shouldCountCommits({ isShallow: false, hasMergeBase: true }), true)
  assert.equal(shouldCountCommits({ isShallow: false, hasMergeBase: false }), true)
})

// The skip path produces an empty countStr; resolveBehindCount must NOT trust
// it and must fall through to the SHA compare (mirrors the live call site).
test('skipped-count path resolves via SHA compare, never via empty countStr', () => {
  assert.equal(
    resolveBehindCount({
      countStr: '',
      currentSha: 'aaa',
      targetSha: 'bbb',
      isShallow: true,
      hasMergeBase: false
    }),
    1
  )
  assert.equal(
    resolveBehindCount({
      countStr: '',
      currentSha: 'same',
      targetSha: 'same',
      isShallow: true,
      hasMergeBase: false
    }),
    0
  )
})

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const realRunGit: RunGitFn = async (args, options = {}) => {
  try {
    const stdout = execFileSync('git', args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })

    return { code: 0, stdout, stderr: '' }
  } catch (error: any) {
    return {
      code: typeof error?.status === 'number' ? error.status : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? '')
    }
  }
}

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-update-test-'))

  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

test('H-08: isGitCheckout and pickGitUpdateRoot accept linked worktree .git files', async () => {
  await withTempDir(async tmp => {
    const bare = path.join(tmp, 'remote.git')
    fs.mkdirSync(bare)
    gitSync(bare, ['init', '--bare', '--initial-branch=hermesv20'])

    const repo = path.join(tmp, 'repo')
    gitSync(tmp, ['clone', bare, repo])
    gitSync(repo, ['config', 'user.email', 'test@example.com'])
    gitSync(repo, ['config', 'user.name', 'Test'])
    gitSync(repo, ['checkout', '-b', 'hermesv20'])
    fs.writeFileSync(path.join(repo, 'README.md'), 'v1\n')
    gitSync(repo, ['add', 'README.md'])
    gitSync(repo, ['commit', '-m', 'init'])
    gitSync(repo, ['push', '-u', 'origin', 'hermesv20'])

    const worktree = path.join(tmp, 'wt-hermesv20')
    gitSync(repo, ['worktree', 'add', '-b', 'wt-branch', worktree, 'HEAD'])

    const nonGit = path.join(tmp, 'plain')
    fs.mkdirSync(nonGit)

    const bogusGitFile = path.join(tmp, 'bogus')
    fs.mkdirSync(bogusGitFile)
    fs.writeFileSync(path.join(bogusGitFile, '.git'), 'not a gitdir pointer\n')

    assert.equal(fs.statSync(path.join(worktree, '.git')).isFile(), true)
    assert.equal(isGitCheckoutSync(repo), true)
    assert.equal(await isGitCheckoutAsync(repo), true)
    assert.equal(isGitCheckoutSync(worktree), true)
    assert.equal(await isGitCheckoutAsync(worktree), true)
    assert.equal(isGitCheckoutSync(nonGit), false)
    assert.equal(await isGitCheckoutAsync(nonGit), false)
    assert.equal(isGitCheckoutSync(bogusGitFile), false)
    assert.equal(await isGitCheckoutAsync(bogusGitFile), false)

    // Linked worktree listed first (e.g. HERMES_DESKTOP_HERMES_ROOT) must win
    // over a later standard checkout with a `.git` directory.
    assert.equal(pickGitUpdateRoot([worktree, repo], nonGit), worktree)
    assert.equal(pickGitUpdateRoot([nonGit, worktree, repo], nonGit), worktree)
  })
})

test('H-09: --single-branch clone falls back to FETCH_HEAD and reports exact behind count + commits', async () => {
  await withTempDir(async tmp => {
    const bare = path.join(tmp, 'remote.git')
    fs.mkdirSync(bare)
    gitSync(bare, ['init', '--bare', '--initial-branch=main'])

    const seed = path.join(tmp, 'seed')
    gitSync(tmp, ['clone', bare, seed])
    gitSync(seed, ['config', 'user.email', 'test@example.com'])
    gitSync(seed, ['config', 'user.name', 'Test'])
    gitSync(seed, ['checkout', '-b', 'main'])
    fs.writeFileSync(path.join(seed, 'app.txt'), 'base\n')
    gitSync(seed, ['add', 'app.txt'])
    gitSync(seed, ['commit', '-m', 'base commit'])
    gitSync(seed, ['push', '-u', 'origin', 'main'])

    // Create hermesv20 one commit ahead of main on the same origin.
    gitSync(seed, ['checkout', '-b', 'hermesv20'])
    fs.writeFileSync(path.join(seed, 'app.txt'), 'v20\n')
    gitSync(seed, ['add', 'app.txt'])
    gitSync(seed, ['commit', '-m', 'hermesv20 release commit'])
    gitSync(seed, ['push', '-u', 'origin', 'hermesv20'])
    const expectedTip = gitSync(seed, ['rev-parse', 'HEAD'])

    // Single-branch clone of main: fetch refspec only covers main, NOT hermesv20.
    const singleBranchClone = path.join(tmp, 'single-clone')
    gitSync(tmp, ['clone', '--single-branch', '--branch', 'main', bare, singleBranchClone])

    const result = await evaluateGitUpdateCheck({
      updateRoot: singleBranchClone,
      branch: 'hermesv20',
      runGitFn: realRunGit
    })

    // Confirm the real --single-branch invariant: origin/hermesv20 was NOT created.
    const verifyOriginBranch = await realRunGit(['rev-parse', '--verify', '--quiet', 'origin/hermesv20'], {
      cwd: singleBranchClone
    })
    assert.notEqual(verifyOriginBranch.code, 0)

    assert.equal(result.error, undefined)
    assert.equal(result.supported, true)
    assert.equal(result.branch, 'hermesv20')
    assert.equal(result.behind, 1)
    assert.equal(result.targetSha, expectedTip)
    assert.equal(result.commits?.length, 1)
    assert.equal(result.commits?.[0]?.summary, 'hermesv20 release commit')
  })
})

test('H-09: unresolved target ref returns explicit error instead of behind: 0', async () => {
  const fakeRunGit: RunGitFn = async args => {
    if (args[0] === 'fetch') {
      return { code: 0, stdout: '', stderr: '' }
    }

    if (args[0] === 'rev-parse') {
      return { code: 128, stdout: '', stderr: 'fatal: Needed a single revision' }
    }

    return { code: 0, stdout: '', stderr: '' }
  }

  assert.equal(await resolveUpdateTargetRef(fakeRunGit, '/fake', 'hermesv20'), null)

  const result = await evaluateGitUpdateCheck({
    updateRoot: '/fake',
    branch: 'hermesv20',
    runGitFn: fakeRunGit
  })

  assert.equal(result.error, 'target-ref-unresolved')
  assert.equal('behind' in result, false)
})

test('H-09: failed rev-list returns explicit error instead of silently parsing empty output as 0', async () => {
  assert.equal(parseCommitCount(''), null)
  assert.equal(parseCommitCount('abc'), null)
  assert.equal(parseCommitCount('0\n'), 0)
  assert.equal(parseCommitCount('4\n'), 4)

  const fakeRunGit: RunGitFn = async args => {
    if (args[0] === 'fetch') {
      return { code: 0, stdout: '', stderr: '' }
    }

    if (args[0] === 'rev-parse' && args.includes('origin/hermesv20^{commit}')) {
      return { code: 0, stdout: 'bbbbbbbb\n', stderr: '' }
    }

    if (args[0] === 'rev-parse' && args.includes('FETCH_HEAD^{commit}')) {
      return { code: 0, stdout: 'bbbbbbbb\n', stderr: '' }
    }

    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: 'aaaaaaaa\n', stderr: '' }
    }

    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
      return { code: 0, stdout: 'main\n', stderr: '' }
    }

    if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
      return { code: 0, stdout: 'false\n', stderr: '' }
    }

    if (args[0] === 'merge-base') {
      return { code: 0, stdout: 'aaaaaaaa\n', stderr: '' }
    }

    if (args[0] === 'rev-list') {
      return { code: 128, stdout: '', stderr: 'fatal: bad revision' }
    }

    return { code: 0, stdout: '', stderr: '' }
  }

  const result = await evaluateGitUpdateCheck({
    updateRoot: '/fake',
    branch: 'hermesv20',
    runGitFn: fakeRunGit
  })

  assert.equal(result.error, 'rev-list-failed')
  assert.equal('behind' in result, false)
})

test('H-09: stale origin/<branch> yields to fresher FETCH_HEAD after scoped fetch', async () => {
  await withTempDir(async tmp => {
    const bare = path.join(tmp, 'remote.git')
    fs.mkdirSync(bare)
    gitSync(bare, ['init', '--bare', '--initial-branch=main'])

    const seed = path.join(tmp, 'seed')
    gitSync(tmp, ['clone', bare, seed])
    gitSync(seed, ['config', 'user.email', 'test@example.com'])
    gitSync(seed, ['config', 'user.name', 'Test'])
    gitSync(seed, ['checkout', '-b', 'main'])
    fs.writeFileSync(path.join(seed, 'app.txt'), 'v1\n')
    gitSync(seed, ['add', 'app.txt'])
    gitSync(seed, ['commit', '-m', 'base commit'])
    gitSync(seed, ['push', '-u', 'origin', 'main'])
    gitSync(seed, ['checkout', '-b', 'hermesv20'])
    gitSync(seed, ['push', '-u', 'origin', 'hermesv20'])
    const staleSha = gitSync(seed, ['rev-parse', 'HEAD'])

    // Clone normally first so refs/remotes/origin/hermesv20 exists at staleSha,
    // then narrow remote.origin.fetch to main only (single-branch refspec).
    const clone = path.join(tmp, 'stale-ref-clone')
    gitSync(tmp, ['clone', '--branch', 'main', bare, clone])
    gitSync(clone, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main'])

    // Advance hermesv20 on origin by 1 commit.
    fs.writeFileSync(path.join(seed, 'app.txt'), 'v2\n')
    gitSync(seed, ['add', 'app.txt'])
    gitSync(seed, ['commit', '-m', 'fresh hermesv20 commit'])
    gitSync(seed, ['push', 'origin', 'hermesv20'])
    const freshSha = gitSync(seed, ['rev-parse', 'HEAD'])

    const result = await evaluateGitUpdateCheck({
      updateRoot: clone,
      branch: 'hermesv20',
      runGitFn: realRunGit
    })

    // origin/hermesv20 is still stuck at staleSha, while FETCH_HEAD moved to freshSha.
    assert.equal(gitSync(clone, ['rev-parse', 'origin/hermesv20']), staleSha)
    assert.equal(gitSync(clone, ['rev-parse', 'FETCH_HEAD']), freshSha)

    const target = await resolveUpdateTargetRef(realRunGit, clone, 'hermesv20')
    assert.deepEqual(target, { ref: 'FETCH_HEAD', sha: freshSha })

    assert.equal(result.error, undefined)
    assert.equal(result.behind, 1)
    assert.equal(result.targetSha, freshSha)
    assert.equal(result.commits?.length, 1)
    assert.equal(result.commits?.[0]?.summary, 'fresh hermesv20 commit')
  })
})

test('evaluateGitUpdateCheck rejects flag-injecting branches and inserts -- before origin and branch', async () => {
  const seenCalls: string[][] = []
  const fakeRunGit: RunGitFn = async args => {
    seenCalls.push(args)

    return { code: 1, stdout: '', stderr: 'offline' }
  }

  await assert.rejects(
    evaluateGitUpdateCheck({
      updateRoot: '/fake',
      branch: '--upload-pack=calc.exe',
      runGitFn: fakeRunGit
    }),
    /must not start with "-"/i
  )
  assert.equal(seenCalls.length, 0)

  await evaluateGitUpdateCheck({
    updateRoot: '/fake',
    branch: 'hermesv20',
    runGitFn: fakeRunGit
  })
  assert.deepEqual(seenCalls[0], ['fetch', '--quiet', '--', 'origin', 'hermesv20'])

  assert.equal(parseDesktopUpdateBranch('--upload-pack=calc.exe', 'hermesv20'), 'hermesv20')
  assert.equal(parseDesktopUpdateBranch('release/v20', 'hermesv20'), 'release/v20')
  assert.equal(parseDesktopUpdateBranch('   ', 'hermesv20'), 'hermesv20')
})

test('preflightStateDbAsync copies state.db with -wal/-shm companions and prunes old backups + companions', async () => {
  await withTempDir(async tmp => {
    const dbPath = path.join(tmp, 'state.db')
    const header = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(128, 0x41)])
    fs.writeFileSync(dbPath, header)
    fs.writeFileSync(`${dbPath}-wal`, Buffer.from('wal-payload'))
    fs.writeFileSync(`${dbPath}-shm`, Buffer.from('shm-payload'))

    // Seed 3 older emergency backups + companions to verify pruning keeps only 2 old + 1 new.
    for (const stamp of ['2025-01-01T00-00-00-000Z', '2025-01-02T00-00-00-000Z', '2025-01-03T00-00-00-000Z']) {
      const oldBak = path.join(tmp, `state.db.pre-update-emergency-${stamp}.bak`)
      fs.writeFileSync(oldBak, header)
      fs.writeFileSync(`${oldBak}-wal`, 'old-wal')
      fs.writeFileSync(`${oldBak}-shm`, 'old-shm')
    }

    const logs: string[] = []
    const res = await preflightStateDbAsync(tmp, msg => logs.push(msg))

    assert.ok(res.backupPath)
    assert.equal(res.walCopied, true)
    assert.equal(res.shmCopied, true)
    assert.equal(fs.existsSync(res.backupPath), true)
    assert.equal(fs.readFileSync(`${res.backupPath}-wal`, 'utf8'), 'wal-payload')
    assert.equal(fs.readFileSync(`${res.backupPath}-shm`, 'utf8'), 'shm-payload')

    // Oldest backup (2025-01-01) and its -wal/-shm companions must be pruned.
    const oldest = path.join(tmp, 'state.db.pre-update-emergency-2025-01-01T00-00-00-000Z.bak')
    assert.equal(fs.existsSync(oldest), false)
    assert.equal(fs.existsSync(`${oldest}-wal`), false)
    assert.equal(fs.existsSync(`${oldest}-shm`), false)
  })
})
