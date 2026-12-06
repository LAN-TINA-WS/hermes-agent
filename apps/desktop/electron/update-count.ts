import fs from 'node:fs'
import path from 'node:path'

import { assertSafeGitBranchRef } from './git-ref-validation'

interface GitCommandResult {
  code: number
  stdout: string
  stderr: string
}

type RunGitFn = (args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<GitCommandResult>

interface ResolvedUpdateTarget {
  ref: string
  sha: string
}

interface UpdateCommitEntry {
  sha: string
  summary: string
  author: string
  at: number
}

function firstLine(text: string): string {
  return (text || '').split('\n').find(Boolean) || ''
}

function isGitdirPointerContent(content: string): boolean {
  const line = (content || '')
    .split(/\r?\n/)
    .map(part => part.trim())
    .find(Boolean)

  return Boolean(line && line.startsWith('gitdir:') && line.slice('gitdir:'.length).trim())
}

// Accept both standard git checkouts (`.git` directory) and linked worktrees /
// submodules (`.git` file containing `gitdir: <path>`).
function isGitCheckoutSync(rootDir: string, fsImpl: typeof fs = fs): boolean {
  if (!rootDir) {
    return false
  }

  const gitPath = path.join(rootDir, '.git')

  try {
    const stat = fsImpl.statSync(gitPath)

    if (stat.isDirectory()) {
      return true
    }

    if (stat.isFile()) {
      return isGitdirPointerContent(fsImpl.readFileSync(gitPath, 'utf8'))
    }

    return false
  } catch {
    return false
  }
}

async function isGitCheckoutAsync(rootDir: string, fsImpl: typeof fs = fs): Promise<boolean> {
  if (!rootDir) {
    return false
  }

  const gitPath = path.join(rootDir, '.git')

  try {
    const stat = await fsImpl.promises.stat(gitPath)

    if (stat.isDirectory()) {
      return true
    }

    if (stat.isFile()) {
      const content = await fsImpl.promises.readFile(gitPath, 'utf8')

      return isGitdirPointerContent(content)
    }

    return false
  } catch {
    return false
  }
}

function pickGitUpdateRoot(candidates: string[], fallback: string, fsImpl: typeof fs = fs): string {
  return candidates.find(candidate => isGitCheckoutSync(candidate, fsImpl)) || candidates[0] || fallback
}

// Strict integer parser for `git rev-list --count` stdout so empty or failed
// git output can be distinguished from a genuine `0` commit distance.
function parseCommitCount(countStr: string): number | null {
  const trimmed = (countStr || '').trim()

  if (!/^\d+$/.test(trimmed)) {
    return null
  }

  return Number.parseInt(trimmed, 10)
}

// Resolve the freshly fetched target commit after `git fetch --quiet origin <branch>`.
// On normal clones, `origin/<branch>` and `FETCH_HEAD` match and we keep
// `origin/<branch>`. On `--single-branch` clones whose fetch refspec excludes
// `<branch>`, `git fetch origin <branch>` updates `FETCH_HEAD` without creating
// (or advancing) `refs/remotes/origin/<branch>` — so fall back to `FETCH_HEAD`.
// Returns null if neither ref resolves so callers report an error instead of
// silently treating empty git output as `behind: 0`.
async function resolveUpdateTargetRef(
  runGitFn: RunGitFn,
  cwd: string,
  branch: string
): Promise<ResolvedUpdateTarget | null> {
  const remoteRef = `origin/${branch}`
  const [remoteRes, fetchHeadRes] = await Promise.all([
    runGitFn(['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`], { cwd }),
    runGitFn(['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'], { cwd })
  ])

  const remoteSha = remoteRes.code === 0 ? remoteRes.stdout.trim() : ''
  const fetchHeadSha = fetchHeadRes.code === 0 ? fetchHeadRes.stdout.trim() : ''

  if (remoteSha && (!fetchHeadSha || remoteSha === fetchHeadSha)) {
    return { ref: remoteRef, sha: remoteSha }
  }

  if (fetchHeadSha) {
    return { ref: 'FETCH_HEAD', sha: fetchHeadSha }
  }

  return null
}

async function readGitCommitLog(runGitFn: RunGitFn, cwd: string, targetRef: string): Promise<UpdateCommitEntry[]> {
  const SEP = '\x1f'
  const REC = '\x1e'

  const { code, stdout } = await runGitFn(
    ['log', `HEAD..${targetRef}`, `--pretty=format:%H${SEP}%s${SEP}%an${SEP}%at${REC}`, '-n', '40'],
    { cwd }
  )

  if (code !== 0 || !stdout) {
    return []
  }

  return stdout
    .split(REC)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const [sha, summary, author, at] = line.split(SEP)

      return { sha, summary, author, at: Number.parseInt(at, 10) * 1000 }
    })
}

// Whether `git rev-list HEAD..origin/<branch> --count` produces a meaningful
// number worth computing. On a SHALLOW checkout (installer clones with
// --depth 1) the local history often shares no merge-base with the freshly
// fetched origin tip, so the count enumerates the entire remote ancestry and
// returns a bogus huge number (e.g. 12104) — see #51922. resolveBehindCount
// discards that bogus count in favour of a SHA compare, so the caller should
// SKIP the expensive rev-list entirely in that case rather than run it and
// throw the result away.
function shouldCountCommits({ isShallow, hasMergeBase }) {
  return !(isShallow && !hasMergeBase)
}

// Resolve how many commits the local checkout is behind origin for the desktop
// update indicator. When the count isn't meaningful (shallow + no merge-base)
// fall back to a binary up-to-date check by SHA, exactly like the official-SSH
// path in checkUpdates() and the CLI guard in hermes_cli/banner.py. Full clones
// (developers / Docker dev images) keep the exact count path unchanged.
function resolveBehindCount({ countStr, currentSha, targetSha, isShallow, hasMergeBase }) {
  if (!shouldCountCommits({ isShallow, hasMergeBase })) {
    if (currentSha && targetSha && currentSha === targetSha) {
      return 0
    }

    return 1 // behind by an unknown amount — show a generic "update available"
  }

  return Number.parseInt(countStr, 10) || 0
}

function parseDesktopUpdateBranch(rawBranch: unknown, defaultBranch: string): string {
  const trimmed = typeof rawBranch === 'string' ? rawBranch.trim() : ''

  if (!trimmed) {
    return defaultBranch
  }

  try {
    return assertSafeGitBranchRef(trimmed, 'update branch')
  } catch {
    return defaultBranch
  }
}

async function evaluateGitUpdateCheck({
  updateRoot,
  branch,
  runGitFn
}: {
  updateRoot: string
  branch: string
  runGitFn: RunGitFn
}) {
  const safeBranch = assertSafeGitBranchRef(branch, 'update branch')
  const fetched = await runGitFn(['fetch', '--quiet', '--', 'origin', safeBranch], { cwd: updateRoot })

  if (fetched.code !== 0) {
    return {
      supported: true,
      branch: safeBranch,
      error: 'fetch-failed',
      message: firstLine(fetched.stderr) || 'git fetch failed.',
      hermesRoot: updateRoot,
      fetchedAt: Date.now()
    }
  }

  const target = await resolveUpdateTargetRef(runGitFn, updateRoot, safeBranch)

  if (!target) {
    return {
      supported: true,
      branch: safeBranch,
      error: 'target-ref-unresolved',
      message: `Unable to resolve fetched target ref for origin/${safeBranch}.`,
      hermesRoot: updateRoot,
      fetchedAt: Date.now()
    }
  }

  const [currentRes, dirtyRes, currentBranchRes, shallowRes, mergeBaseRes] = await Promise.all([
    runGitFn(['rev-parse', 'HEAD'], { cwd: updateRoot }),
    runGitFn(['status', '--porcelain'], { cwd: updateRoot }),
    runGitFn(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: updateRoot }),
    runGitFn(['rev-parse', '--is-shallow-repository'], { cwd: updateRoot }),
    // merge-base exits non-zero with empty stdout when HEAD shares no common
    // ancestor with the freshly fetched tip — exactly the shallow-clone case.
    runGitFn(['merge-base', 'HEAD', target.ref], { cwd: updateRoot })
  ])

  const currentSha = currentRes.code === 0 ? currentRes.stdout.trim() : ''
  const dirtyStr = dirtyRes.code === 0 ? dirtyRes.stdout.trim() : ''
  const currentBranch = currentBranchRes.code === 0 ? currentBranchRes.stdout.trim() : ''
  const isShallow = shallowRes.code === 0 && shallowRes.stdout.trim() === 'true'
  const hasMergeBase = mergeBaseRes.code === 0 && Boolean(mergeBaseRes.stdout.trim())

  // Only enumerate the commit count when it is meaningful. On a shallow checkout
  // with no merge-base, `rev-list --count` walks the entire remote ancestry
  // (thousands of commits, see #51922) and resolveBehindCount discards the
  // result anyway in favour of a SHA compare — so skip the expensive query.
  let countStr = ''

  if (shouldCountCommits({ isShallow, hasMergeBase })) {
    const countRes = await runGitFn(['rev-list', `HEAD..${target.ref}`, '--count'], { cwd: updateRoot })
    const parsedCount = countRes.code === 0 ? parseCommitCount(countRes.stdout) : null

    if (parsedCount === null) {
      return {
        supported: true,
        branch: safeBranch,
        error: 'rev-list-failed',
        message: firstLine(countRes.stderr) || `Failed to count commits between HEAD and ${target.ref}.`,
        hermesRoot: updateRoot,
        fetchedAt: Date.now()
      }
    }

    countStr = String(parsedCount)
  }

  const behind = resolveBehindCount({
    countStr,
    currentSha,
    targetSha: target.sha,
    isShallow,
    hasMergeBase
  })

  const commits = behind > 0 ? await readGitCommitLog(runGitFn, updateRoot, target.ref) : []

  return {
    supported: true,
    branch: safeBranch,
    currentBranch,
    behind,
    currentSha,
    targetSha: target.sha,
    commits,
    dirty: dirtyStr.length > 0,
    hermesRoot: updateRoot,
    fetchedAt: Date.now()
  }
}

// ── Pre-flight state.db integrity guard (#68474) ─────────────────────
// Asynchronously verify state.db and snapshot state.db alongside any SQLite
// WAL/SHM sidecars (-wal / -shm) AFTER backends are quiesced so we never block
// the Electron main thread or capture a torn/stale WAL snapshot.
async function preflightStateDbAsync(
  hermesHome: string,
  rememberLog: (msg: string) => void,
  fsImpl: typeof fs = fs
): Promise<{ backupPath: string | null; walCopied: boolean; shmCopied: boolean }> {
  const stateDbPath = path.join(hermesHome, 'state.db')
  let stat: fs.Stats

  try {
    stat = await fsImpl.promises.stat(stateDbPath)
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      rememberLog('[updates] state.db pre-flight: not found (fresh install?)')

      return { backupPath: null, shmCopied: false, walCopied: false }
    }

    rememberLog(`[updates] could not stat state.db before update: ${err?.message || err}`)

    return { backupPath: null, shmCopied: false, walCopied: false }
  }

  if (!stat.isFile()) {
    rememberLog('[updates] state.db pre-flight: not a regular file')

    return { backupPath: null, shmCopied: false, walCopied: false }
  }

  if (stat.size <= 100) {
    rememberLog(`[updates] state.db too small (${stat.size} bytes) for a valid SQLite database`)

    return { backupPath: null, shmCopied: false, walCopied: false }
  }

  try {
    const header = Buffer.alloc(16)
    const handle = await fsImpl.promises.open(stateDbPath, 'r')

    try {
      await handle.read(header, 0, 16, 0)
    } finally {
      await handle.close()
    }

    const expectedHeader = Buffer.from('SQLite format 3\0')
    const headerOk = header.equals(expectedHeader)

    rememberLog(
      `[updates] state.db pre-flight: size=${stat.size}, ` + `headerOk=${headerOk}, headerHex=${header.toString('hex')}`
    )

    if (!headerOk) {
      rememberLog(
        '[updates] state.db header is INVALID before update — ' +
          'this indicates pre-existing corruption or a concurrent write issue'
      )
    }

    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const emergencyPath = path.join(hermesHome, `state.db.pre-update-emergency-${ts}.bak`)

    try {
      await fsImpl.promises.copyFile(stateDbPath, emergencyPath)

      const copyCompanion = async (suffix: '-wal' | '-shm'): Promise<boolean> => {
        try {
          await fsImpl.promises.copyFile(`${stateDbPath}${suffix}`, `${emergencyPath}${suffix}`)

          return true
        } catch (err: any) {
          if (err?.code !== 'ENOENT') {
            rememberLog(`[updates] emergency state.db${suffix} backup skipped: ${err?.message || err}`)
          }

          return false
        }
      }

      const [walCopied, shmCopied] = await Promise.all([copyCompanion('-wal'), copyCompanion('-shm')])
      const emergStat = await fsImpl.promises.stat(emergencyPath)
      const companionNote = [walCopied ? '+wal' : '', shmCopied ? '+shm' : ''].filter(Boolean).join('')

      rememberLog(
        `[updates] emergency state.db backup: ${emergencyPath} ` +
          `(${emergStat.size} bytes${companionNote ? `, ${companionNote}` : ''})`
      )

      // Prune to the 2 most recent emergency backups (plus their WAL/SHM companions).
      try {
        const homeDir = await fsImpl.promises.readdir(hermesHome)
        const backups = homeDir
          .filter(
            f =>
              f.startsWith('state.db.pre-update-emergency-') && f.endsWith('.bak') && f !== path.basename(emergencyPath)
          )
          .sort()
          .reverse()

        for (const old of backups.slice(2)) {
          for (const suffix of ['', '-wal', '-shm']) {
            try {
              await fsImpl.promises.unlink(path.join(hermesHome, `${old}${suffix}`))
            } catch {
              void 0
            }
          }
        }
      } catch {
        void 0
      }

      return { backupPath: emergencyPath, shmCopied, walCopied }
    } catch (copyErr: any) {
      rememberLog(`[updates] emergency state.db backup failed: ${copyErr?.message || copyErr}`)

      return { backupPath: null, shmCopied: false, walCopied: false }
    }
  } catch (statErr: any) {
    rememberLog(`[updates] could not read state.db before update: ${statErr?.message || statErr}`)

    return { backupPath: null, shmCopied: false, walCopied: false }
  }
}

export {
  evaluateGitUpdateCheck,
  isGitCheckoutAsync,
  isGitCheckoutSync,
  parseCommitCount,
  parseDesktopUpdateBranch,
  pickGitUpdateRoot,
  preflightStateDbAsync,
  readGitCommitLog,
  resolveBehindCount,
  resolveUpdateTargetRef,
  shouldCountCommits
}
export type { GitCommandResult, ResolvedUpdateTarget, RunGitFn, UpdateCommitEntry }
