// Git ops backing the coding rail + Codex-style review pane. Built on `simple-git`
// (a maintained wrapper around the system git binary — same git the rest of the
// app shells to, no native build) so we read structured status()/diffSummary()
// results instead of hand-parsing porcelain. Reads degrade to null/empty on a
// non-repo / remote backend; mutations reject so the renderer can toast.

import { execFile } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import simpleGit from 'simple-git'

import { assertSafeGitRevision } from './git-ref-validation'
import { findGitRootAsync } from './git-root'
import { rejectUnsafePathSyntax, resolveRequestedPathForIpc, sensitiveFileBlockReason } from './hardening'
import { assertSafeMutatingGitRepoPath, type GitMutationGuardOptions, isPathInsideRoot } from './ipc-security'
import { isWslUncPath, resolveLocalReadPath } from './wsl-path-bridge'

const COMMIT_CONTEXT_DIFF_MAX_CHARS = 120_000
const COMMIT_CONTEXT_UNTRACKED_MAX = 80
const REVIEW_DIFF_MAX_CHARS = 2 * 1024 * 1024
const REVIEW_FILE_CAP = 2_000
const UNTRACKED_LINE_COUNT_CONCURRENCY = 16
const UNTRACKED_LINE_COUNT_MAX_BYTES = 1024 * 1024

const DEFAULT_BRANCH_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_BRANCH_CACHE_MAX = 256
const defaultBranchCache = new Map<string, { value: string | null; cachedAt: number }>()
const defaultBranchInflight = new Map<string, Promise<string | null>>()

const SIMPLE_GIT_CACHE_MAX = 64
const simpleGitCache = new Map<string, ReturnType<typeof simpleGit>>()
// Matches simple-git's `isBadArgument` regex so spaced paths, non-ASCII/Chinese
// usernames, and parenthesized paths (`(x86)`) all opt into the trusted-binary
// flag instead of crashing with GitPluginError.
const SIMPLE_GIT_SAFE_BINARY_RE = /^([a-z]:)?([a-z0-9/.\\_~-]+)$/i
const SIMPLE_GIT_WRONG_CHARS_WARN =
  'Invalid value supplied for custom binary, restricted characters must be removed or supply the unsafe.allowUnsafeCustomBinary option'

const repoStatusInflight = new Map<string, Promise<any>>()

function invalidateRepoStatusCache(cwd?: string): void {
  if (cwd) {
    defaultBranchCache.delete(cwd)
  } else {
    defaultBranchCache.clear()
    simpleGitCache.clear()
  }
}

// GUI-launched Electron apps on macOS inherit only a minimal PATH (no
// /opt/homebrew/bin or /usr/local/bin), so `gh` — and the `git` gh shells out
// to — aren't found. Augment PATH with the resolved gh dir + the common
// package-manager bins so gh runs the same way it does in a terminal.
function ghEnv(ghBin) {
  const extra = [ghBin ? path.dirname(ghBin) : '', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].filter(
    dir => dir && dir !== '.'
  )

  return { ...process.env, PATH: [...extra, process.env.PATH].filter(Boolean).join(path.delimiter) }
}

// Run the `gh` CLI in a repo. Resolves { ok, stdout } so callers branch on
// availability/auth without a throw. gh missing/unauthed → ok:false.
function runGh(args, cwd, ghBin): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve => {
    execFile(
      ghBin || 'gh',
      args,
      { cwd, env: ghEnv(ghBin), windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') })
    )
  })
}

function gitFor(cwd, gitBin) {
  // `gitBin` is resolved inside the Electron main process from known install
  // locations or PATH — never renderer/user input. simple-git's custom-binary
  // validation rejects spaces (`C:\Program Files\Git\cmd\git.exe`), non-ASCII
  // usernames (`C:\Users\张三\...`), and parentheses (`(x86)`), and also logs
  // `WRONG_CHARS_ERR` via `console.warn` on every construction even when
  // `allowUnsafeCustomBinary` is enabled.
  const binary = gitBin || 'git'
  const cacheKey = `${cwd}\0${binary}`
  const cached = simpleGitCache.get(cacheKey)

  if (cached) {
    // Guardrail: verify `baseDir` still exists so deleted worktrees still fail
    // at construction time instead of reusing a stale cached handle.
    if (fsSync.existsSync(cwd)) {
      simpleGitCache.delete(cacheKey)
      simpleGitCache.set(cacheKey, cached)

      return cached
    }

    simpleGitCache.delete(cacheKey)
  }

  const needsUnsafeBinary = Boolean(gitBin) && !SIMPLE_GIT_SAFE_BINARY_RE.test(gitBin)
  const originalWarn = console.warn

  if (needsUnsafeBinary) {
    console.warn = (...args: unknown[]) => {
      if (args.length === 1 && args[0] === SIMPLE_GIT_WRONG_CHARS_WARN) {
        return
      }

      originalWarn.apply(console, args)
    }
  }

  let instance: ReturnType<typeof simpleGit>

  try {
    instance = simpleGit({
      baseDir: cwd,
      binary,
      config: ['core.quotepath=false'],
      maxConcurrentProcesses: 4,
      trimmed: false,
      ...(needsUnsafeBinary ? { unsafe: { allowUnsafeCustomBinary: true } } : {})
    })
  } finally {
    if (needsUnsafeBinary) {
      console.warn = originalWarn
    }
  }

  if (simpleGitCache.size >= SIMPLE_GIT_CACHE_MAX) {
    const oldest = simpleGitCache.keys().next().value

    if (oldest !== undefined) {
      simpleGitCache.delete(oldest)
    }
  }

  simpleGitCache.set(cacheKey, instance)

  return instance
}

async function resolveRepoCwd(repoPath: unknown, purpose: string): Promise<{ cwd: string; repoRoot: string | null }> {
  const readPath = resolveLocalReadPath(String(repoPath ?? ''))
  const requested = resolveRequestedPathForIpc(readPath, {
    allowWslUnc: isWslUncPath(readPath),
    purpose
  })
  const gitRoot = await findGitRootAsync(requested)

  return {
    cwd: gitRoot || requested,
    repoRoot: gitRoot
  }
}

// simple-git reports renames as `old => new` (and `dir/{old => new}/f`); resolve
// to the NEW path so the row addresses the real file for diff/stage.
function resolveRenamePath(raw) {
  const path = String(raw || '').trim()

  if (!path.includes(' => ')) {
    return path
  }

  const brace = path.match(/^(.*)\{(.*) => (.*)\}(.*)$/)

  if (brace) {
    const [, prefix, , to, suffix] = brace

    return `${prefix}${to}${suffix}`.replace(/\/{2,}/g, '/')
  }

  return path.split(' => ').pop().trim()
}

// DiffResult.files → Map<path, {added, removed}> (binary files carry no line
// delta).
function countsByPath(summary) {
  const map = new Map()

  for (const file of summary.files) {
    map.set(resolveRenamePath(file.file), {
      added: file.binary ? 0 : file.insertions,
      removed: file.binary ? 0 : file.deletions
    })
  }

  return map
}

// Untracked files don't appear in diffSummary(); count insertions from disk so
// the review tree can show +N for new files (matches an all-add diff view).
// Insertions = line count: newline bytes, plus one for a final unterminated
// line. Binary (NUL byte) → 0, mirroring git numstat's "-".
async function untrackedInsertions(cwd, relPath) {
  try {
    const fullPath = path.join(cwd, relPath)
    const stat = await fs.stat(fullPath)

    if (!stat.isFile() || stat.size > UNTRACKED_LINE_COUNT_MAX_BYTES) {
      return 0
    }

    const buf = await fs.readFile(fullPath)

    if (buf.includes(0)) {
      return 0
    }

    let lines = 0

    for (const byte of buf) {
      if (byte === 10) {
        lines++
      }
    }

    return buf.length > 0 && buf[buf.length - 1] !== 10 ? lines + 1 : lines
  } catch {
    return 0
  }
}

function capText(text, maxChars, label = 'truncated') {
  const value = String(text || '')

  if (value.length <= maxChars) {
    return value
  }

  return `${value.slice(0, maxChars)}\n# ${label}: ${value.length - maxChars} chars omitted\n`
}

async function fillUntrackedCounts(cwd, files) {
  const pending = files.filter(file => file.status === '?' && file.added === 0 && file.removed === 0)

  for (let i = 0; i < pending.length; i += UNTRACKED_LINE_COUNT_CONCURRENCY) {
    await Promise.all(
      pending.slice(i, i + UNTRACKED_LINE_COUNT_CONCURRENCY).map(async file => {
        file.added = await untrackedInsertions(cwd, file.path)
      })
    )
  }
}

// Resolve the base ref for "all branch changes": merge-base with the remote
// default branch (origin/HEAD), falling back to common trunk names.
async function branchBase(git) {
  const candidates = []

  try {
    const head = (await git.revparse(['--abbrev-ref', 'origin/HEAD'])).trim()

    if (head) {
      candidates.push(head)
    }
  } catch {
    // No origin/HEAD configured.
  }

  candidates.push('origin/main', 'origin/master', 'main', 'master')

  for (const ref of candidates) {
    try {
      const base = (await git.raw(['merge-base', 'HEAD', ref])).trim()

      if (base) {
        return base
      }
    } catch {
      // Ref doesn't exist; try the next candidate.
    }
  }

  return null
}

// Resolve the repo's default branch NAME ("main" / "master" / …), preferring
// the remote's HEAD, then common local trunk names. Null when none is found
// (e.g. a fresh repo with only a feature branch). Cached per repo (5 min TTL)
// because trunk refs almost never change between status polls.
async function defaultBranchName(cwd: string, git): Promise<string | null> {
  const now = Date.now()
  const cached = defaultBranchCache.get(cwd)

  if (cached && now - cached.cachedAt < DEFAULT_BRANCH_CACHE_TTL_MS) {
    return cached.value
  }

  const inflight = defaultBranchInflight.get(cwd)

  if (inflight) {
    return inflight
  }

  const pending = (async () => {
    let resolved: string | null = null

    try {
      const head = (await git.revparse(['--abbrev-ref', 'origin/HEAD'])).trim()

      // "origin/main" → "main"; skip the bare "origin/HEAD" placeholder.
      if (head && head !== 'origin/HEAD') {
        resolved = head.replace(/^origin\//, '')
      }
    } catch {
      // No origin/HEAD configured.
    }

    if (!resolved) {
      // Prefer a local trunk, then a remote-only one (returns the clean name either
      // way) so "branch off main" works even before main is checked out locally.
      for (const ref of [
        'refs/heads/main',
        'refs/heads/master',
        'refs/remotes/origin/main',
        'refs/remotes/origin/master'
      ]) {
        try {
          await git.raw(['rev-parse', '--verify', '--quiet', ref])

          resolved = ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '')

          break
        } catch {
          // Ref doesn't exist; try the next candidate.
        }
      }
    }

    if (defaultBranchCache.has(cwd)) {
      defaultBranchCache.delete(cwd)
    } else if (defaultBranchCache.size >= DEFAULT_BRANCH_CACHE_MAX) {
      const oldest = defaultBranchCache.keys().next().value

      if (oldest !== undefined) {
        defaultBranchCache.delete(oldest)
      }
    }

    defaultBranchCache.set(cwd, { value: resolved, cachedAt: Date.now() })

    return resolved
  })().finally(() => {
    defaultBranchInflight.delete(cwd)
  })

  defaultBranchInflight.set(cwd, pending)

  return pending
}

// A status file's single-letter classification, preferring the staged (index)
// code over the worktree code; untracked wins (simple-git marks both '?').
function statusLetter(file) {
  if (file.index === '?' || file.working_dir === '?') {
    return '?'
  }

  const code = file.index && file.index !== ' ' ? file.index : file.working_dir

  return (code || 'M').toUpperCase()
}

const isStaged = file => Boolean(file.index && file.index !== ' ' && file.index !== '?')

async function reviewList(repoPath, scope, baseRef, gitBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'Review list'))
  } catch {
    return { files: [], base: null }
  }

  const git = gitFor(cwd, gitBin)

  try {
    if (scope === 'branch' || scope === 'lastTurn') {
      const rawBase = scope === 'branch' ? await branchBase(git) : baseRef

      if (!rawBase) {
        return { files: [], base: null, repoRoot: cwd }
      }

      const base = assertSafeGitRevision(rawBase, 'base ref')
      const range = scope === 'branch' ? `${base}...HEAD` : base
      const summary = await git.diffSummary(['--numstat', range, '--'])

      const files = summary.files.slice(0, REVIEW_FILE_CAP).map(file => ({
        path: resolveRenamePath(file.file),
        added: 'insertions' in file ? file.insertions : 0,
        removed: 'deletions' in file ? file.deletions : 0,
        status: 'M',
        staged: false
      }))

      // "Last turn" also surfaces files created since the baseline (untracked).
      if (scope === 'lastTurn' && files.length < REVIEW_FILE_CAP) {
        // Keep untracked directories compact. A recursive status can produce
        // hundreds of thousands of rows for browser profiles, generated
        // artifacts, or dependency trees before the response reaches the
        // renderer.
        const status = await git.status(['--untracked-files=normal'])
        const knownPaths = new Set(files.map(file => file.path))

        for (const p of status.not_added) {
          if (files.length >= REVIEW_FILE_CAP) {
            break
          }

          if (!knownPaths.has(p)) {
            files.push({ path: p, added: 0, removed: 0, status: '?', staged: false })
            knownPaths.add(p)
          }
        }
      }

      files.sort((a, b) => a.path.localeCompare(b.path))
      await fillUntrackedCounts(cwd, files)

      return { files, base, repoRoot: cwd }
    }

    // Default: uncommitted (staged + unstaged + untracked), one row per path.
    const [status, staged, unstaged] = await Promise.all([
      // `normal` reports an untracked directory as one row instead of walking
      // every descendant. The result is also capped before per-file stat/read
      // work and before crossing the Electron IPC boundary.
      git.status(['--untracked-files=normal']),
      git.diffSummary(['--numstat', '--cached']),
      git.diffSummary(['--numstat'])
    ])

    const stagedCounts = countsByPath(staged)
    const unstagedCounts = countsByPath(unstaged)

    const files = status.files.slice(0, REVIEW_FILE_CAP).map(file => {
      const filePath = resolveRenamePath(file.path)
      const sc = stagedCounts.get(filePath) || { added: 0, removed: 0 }
      const uc = unstagedCounts.get(filePath) || { added: 0, removed: 0 }

      return {
        path: filePath,
        added: sc.added + uc.added,
        removed: sc.removed + uc.removed,
        status: statusLetter(file),
        staged: isStaged(file)
      }
    })

    files.sort((a, b) => a.path.localeCompare(b.path))
    await fillUntrackedCounts(cwd, files)

    return { files, base: null, repoRoot: cwd }
  } catch {
    return { files: [], base: null }
  }
}

function capReviewDiff(diff: string): string {
  return capText(diff, REVIEW_DIFF_MAX_CHARS, 'diff truncated (output exceeded 2 MB limit)')
}

function assertSafeRepoRelativeFilePath(
  cwd: string,
  rawFilePath: unknown,
  purpose: string,
  options: { blockSensitive?: boolean } = {}
): { relPath: string; resolvedTarget: string } {
  const raw = rejectUnsafePathSyntax(rawFilePath, purpose)

  if (
    /^file:/i.test(raw) ||
    raw === '~' ||
    raw.startsWith('~/') ||
    raw.startsWith('~\\') ||
    path.isAbsolute(raw) ||
    path.win32.isAbsolute(raw) ||
    path.posix.isAbsolute(raw) ||
    /^[A-Za-z]:/.test(raw)
  ) {
    throw new Error(`${purpose} blocked: absolute or home-relative file paths are not allowed.`)
  }

  const segments = raw.replace(/\\/g, '/').split('/')

  if (segments.some(segment => segment === '..')) {
    throw new Error(`${purpose} blocked: path traversal ("..") is not allowed.`)
  }

  const resolvedTarget = path.resolve(cwd, raw)

  if (!isPathInsideRoot(resolvedTarget, cwd)) {
    throw new Error(`${purpose} blocked: file path escapes repository root.`)
  }

  if (options.blockSensitive !== false) {
    const rawSensitive = sensitiveFileBlockReason(raw)

    if (rawSensitive) {
      throw new Error(`${purpose} blocked for sensitive file: ${rawSensitive}`)
    }

    const resolvedSensitive = sensitiveFileBlockReason(resolvedTarget)

    if (resolvedSensitive) {
      throw new Error(`${purpose} blocked for sensitive file: ${resolvedSensitive}`)
    }
  }

  return { relPath: raw, resolvedTarget }
}

async function assertExistingTargetContainment(
  cwd: string,
  resolvedTarget: string,
  purpose: string,
  options: { blockSensitive?: boolean } = {}
): Promise<{ realCwd: string; realTarget: string } | null> {
  const realCwd = await fs.realpath(cwd)
  let stat: fsSync.Stats

  try {
    stat = await fs.stat(resolvedTarget)
  } catch (error: any) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return null
    }

    throw error
  }

  if (!stat.isFile()) {
    return null
  }

  const realTarget = await fs.realpath(resolvedTarget)
  rejectUnsafePathSyntax(realTarget, purpose, { allowWslUnc: isWslUncPath(realCwd) })

  if (!isPathInsideRoot(realTarget, realCwd)) {
    throw new Error(`${purpose} blocked: resolved file path escapes repository root.`)
  }

  if (options.blockSensitive !== false) {
    const realSensitive = sensitiveFileBlockReason(realTarget)

    if (realSensitive) {
      throw new Error(`${purpose} blocked for sensitive file: ${realSensitive}`)
    }
  }

  return { realCwd, realTarget }
}

async function reviewDiff(repoPath, filePath, scope, baseRef, staged, gitBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'Review diff'))
  } catch {
    return ''
  }

  const { relPath, resolvedTarget } = assertSafeRepoRelativeFilePath(cwd, filePath, 'Review diff', {
    blockSensitive: true
  })
  const existingTarget = await assertExistingTargetContainment(cwd, resolvedTarget, 'Review diff', {
    blockSensitive: true
  })

  const git = gitFor(cwd, gitBin)
  const safe = args => git.diff(args).catch(() => '')

  if (scope === 'branch') {
    const rawBase = await branchBase(git)

    if (!rawBase) {
      return ''
    }

    const base = assertSafeGitRevision(rawBase, 'base ref')

    return capReviewDiff(await safe([`${base}...HEAD`, '--', relPath]))
  }

  if (scope === 'lastTurn') {
    if (!baseRef) {
      return ''
    }

    const safeBase = assertSafeGitRevision(baseRef, 'base ref')

    return capReviewDiff(await safe([safeBase, '--', relPath]))
  }

  if (staged) {
    return capReviewDiff(await safe(['--cached', '--', relPath]))
  }

  const worktree = await safe(['--', relPath])

  if (worktree.trim()) {
    return capReviewDiff(worktree)
  }

  if (!existingTarget) {
    return ''
  }

  // Untracked file: no worktree diff exists, so synthesize an all-add diff via
  // --no-index (exits non-zero by design when files differ, so go around
  // simple-git's reject-on-nonzero with a raw execFile).
  const synthetic = await new Promise<string>(resolve => {
    execFile(
      gitBin || 'git',
      ['-c', 'core.quotepath=false', 'diff', '--no-index', '--', '/dev/null', relPath],
      { cwd: existingTarget.realCwd, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (_err, stdout) => resolve(String(stdout || ''))
    )
  })

  return capReviewDiff(synthetic)
}

// Working-tree-vs-HEAD diff for ONE file — the "what changed since the last
// commit" view used by the file preview. Unlike reviewDiff this never synthesizes
// a full-add for a clean tracked file (so a pristine file shows no diff); it only
// all-adds a genuinely untracked file.
async function fileDiffVsHead(repoPath, filePath, gitBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'File diff'))
  } catch {
    return ''
  }

  const { relPath, resolvedTarget } = assertSafeRepoRelativeFilePath(cwd, filePath, 'File diff', {
    blockSensitive: true
  })
  const existingTarget = await assertExistingTargetContainment(cwd, resolvedTarget, 'File diff', {
    blockSensitive: true
  })

  const git = gitFor(cwd, gitBin)
  const head = await git.diff(['HEAD', '--', relPath]).catch(() => '')

  if (head.trim()) {
    return capReviewDiff(head)
  }

  // No tracked changes vs HEAD. Only synthesize an all-add diff for a file git
  // doesn't know yet; a clean tracked file must return empty.
  const status = await git.raw(['status', '--porcelain', '--', relPath]).catch(() => '')

  if (!status.trim().startsWith('??') || !existingTarget) {
    return ''
  }

  const synthetic = await new Promise<string>(resolve => {
    execFile(
      gitBin || 'git',
      ['-c', 'core.quotepath=false', 'diff', '--no-index', '--', '/dev/null', relPath],
      { cwd: existingTarget.realCwd, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (_err, stdout) => resolve(String(stdout || ''))
    )
  })

  return capReviewDiff(synthetic)
}

async function hasHeadCommit(git): Promise<boolean> {
  try {
    const sha = (await git.raw(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim()

    return Boolean(sha)
  } catch {
    return false
  }
}

async function reviewStage(repoPath, filePath, gitBin, guard?: GitMutationGuardOptions) {
  const { cwd } = await resolveRepoCwd(repoPath, 'Review stage')
  await assertSafeMutatingGitRepoPath(cwd, { ...(guard ?? {}), purpose: 'Review stage' })
  const safePath = filePath
    ? assertSafeRepoRelativeFilePath(cwd, filePath, 'Review stage', { blockSensitive: false }).relPath
    : null

  await gitFor(cwd, gitBin).raw(safePath ? ['add', '--', safePath] : ['add', '-A'])
  invalidateRepoStatusCache(cwd)

  return { ok: true }
}

async function reviewUnstage(repoPath, filePath, gitBin, guard?: GitMutationGuardOptions) {
  const { cwd } = await resolveRepoCwd(repoPath, 'Review unstage')
  await assertSafeMutatingGitRepoPath(cwd, { ...(guard ?? {}), purpose: 'Review unstage' })
  const safePath = filePath
    ? assertSafeRepoRelativeFilePath(cwd, filePath, 'Review unstage', { blockSensitive: false }).relPath
    : null
  const git = gitFor(cwd, gitBin)

  try {
    if (await hasHeadCommit(git)) {
      await git.raw(safePath ? ['reset', '-q', 'HEAD', '--', safePath] : ['reset', '-q', 'HEAD'])
    } else {
      // Unborn HEAD (fresh repo with 0 commits): `git reset HEAD` fails with
      // "ambiguous argument 'HEAD'". Remove entries from the index directly.
      await git.raw(
        safePath
          ? ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', safePath]
          : ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '.']
      )
    }
  } finally {
    invalidateRepoStatusCache(cwd)
  }

  return { ok: true }
}

// Discard changes back to the committed state. Destructive — the renderer
// confirms first. Restores tracked files, unstages staged new files, and removes
// untracked ones, propagating real filesystem/lock errors instead of swallowing them.
async function reviewRevert(repoPath, filePath, gitBin, guard?: GitMutationGuardOptions) {
  const { cwd } = await resolveRepoCwd(repoPath, 'Review revert')
  await assertSafeMutatingGitRepoPath(cwd, { ...(guard ?? {}), purpose: 'Review revert' })
  const safePath = filePath
    ? assertSafeRepoRelativeFilePath(cwd, filePath, 'Review revert', { blockSensitive: false }).relPath
    : null
  const git = gitFor(cwd, gitBin)
  const hasHead = await hasHeadCommit(git)

  try {
    if (safePath) {
      const existsInHead =
        hasHead &&
        Boolean(
          await git
            .raw(['cat-file', '-e', `HEAD:${safePath}`])
            .then(() => true)
            .catch(() => false)
        )

      if (existsInHead) {
        await git.raw(['checkout', 'HEAD', '--', safePath])
      } else {
        // Staged new file (absent from HEAD) or untracked file: remove from
        // index first so `clean -fd` actually deletes it on disk.
        await git.raw(['rm', '-f', '--cached', '-r', '--ignore-unmatch', '--', safePath])
        await git.raw(['clean', '-fd', '--', safePath])
      }
    } else if (hasHead) {
      await git.raw(['reset', '--hard', 'HEAD'])
      await git.raw(['clean', '-fd'])
    } else {
      await git.raw(['rm', '-f', '--cached', '-r', '--ignore-unmatch', '.'])
      await git.raw(['clean', '-fd'])
    }
  } finally {
    invalidateRepoStatusCache(cwd)
  }

  return { ok: true }
}

// Resolve a ref to a commit sha (captures the turn baseline for "Last turn").
async function reviewRevParse(repoPath, ref, gitBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'Review rev-parse'))
  } catch {
    return null
  }

  const safeRef =
    ref !== undefined && ref !== null && String(ref).trim() !== ''
      ? assertSafeGitRevision(ref, 'rev-parse ref')
      : 'HEAD'

  try {
    return (await gitFor(cwd, gitBin).revparse([safeRef])).trim() || null
  } catch {
    return null
  }
}

async function pushCurrentBranch(git, status): Promise<void> {
  if (status.detached || !status.current || status.current === 'HEAD') {
    throw new Error('Cannot push from a detached HEAD. Check out a branch first.')
  }

  if (status.tracking) {
    await git.push()
  } else {
    await git.raw(['push', '-u', 'origin', status.current])
  }
}

// Commit the working tree. Mirrors VS Code: if nothing is staged, stage
// everything first ("commit all"), then commit. Optionally push afterward,
// setting upstream on the first push.
async function reviewCommit(repoPath, message, push, gitBin, guard?: GitMutationGuardOptions) {
  const { cwd } = await resolveRepoCwd(repoPath, 'Review commit')
  await assertSafeMutatingGitRepoPath(cwd, { ...(guard ?? {}), purpose: 'Review commit' })
  const git = gitFor(cwd, gitBin)

  try {
    const status = await git.status(['--untracked-files=normal'])

    // Use `status.files.some(isStaged)` rather than `status.staged.length`:
    // simple-git omits staged renames/copies (`R `, `RM`, `C `) from `status.staged`.
    if (!status.files.some(isStaged)) {
      await git.raw(['add', '-A'])
    }

    await git.commit(message)

    if (push) {
      const fresh = await git.status(['--untracked-files=normal'])
      await pushCurrentBranch(git, fresh)
    }
  } finally {
    invalidateRepoStatusCache(cwd)
  }

  return { ok: true }
}

// Gather the context the model needs to draft a commit message: the diff of
// what *will* be committed (staged when anything is staged, else everything
// vs HEAD — mirroring reviewCommit's "stage all when nothing staged" rule),
// the names of untracked files (which carry no diff), and recent commit
// subjects for style. Diff is capped so the payload stays bounded. Reads only.
async function reviewCommitContext(repoPath, gitBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'Review commit context'))
  } catch {
    return { diff: '', recent: '' }
  }

  const git = gitFor(cwd, gitBin)
  const safe = args => git.diff(args).catch(() => '')

  let status

  try {
    status = await git.status(['--untracked-files=normal'])
  } catch {
    return { diff: '', recent: '' }
  }

  // What will land: staged changes if any, otherwise all tracked changes vs HEAD.
  let diff = capText(
    status.files.some(isStaged) ? await safe(['--cached']) : await safe(['HEAD']),
    COMMIT_CONTEXT_DIFF_MAX_CHARS,
    'diff truncated for commit-message generation'
  )

  // Untracked files have no diff — list them so new files aren't invisible.
  const untracked = status.not_added || []

  if (untracked.length > 0) {
    const visible = untracked.slice(0, COMMIT_CONTEXT_UNTRACKED_MAX)
    const omitted = untracked.length - visible.length

    const note =
      `\n# New (untracked) files:\n${visible.map(p => `#   ${p}`).join('\n')}\n` +
      (omitted > 0 ? `#   ... ${omitted} more omitted\n` : '')

    diff = diff ? `${diff}${note}` : note
  }

  const recent = await git.raw(['log', '-n', '10', '--pretty=format:%s']).catch(() => '')

  return { diff: diff || '', recent: String(recent || '').trim() }
}

async function reviewPush(repoPath, gitBin, guard?: GitMutationGuardOptions) {
  const { cwd } = await resolveRepoCwd(repoPath, 'Review push')
  await assertSafeMutatingGitRepoPath(cwd, { ...(guard ?? {}), purpose: 'Review push' })
  const git = gitFor(cwd, gitBin)

  try {
    const status = await git.status(['--untracked-files=normal'])
    await pushCurrentBranch(git, status)
  } finally {
    invalidateRepoStatusCache(cwd)
  }

  return { ok: true }
}

// gh availability + auth + whether this branch already has a PR. Reads only;
// drives the PR button's enabled/label state. `ghReady` is false when gh is
// missing OR not authenticated — either way the PR action can't run.
async function reviewShipInfo(repoPath, ghBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'Review ship info'))
  } catch {
    return { ghReady: false, pr: null }
  }

  const auth = await runGh(['auth', 'status'], cwd, ghBin)

  if (!auth.ok) {
    return { ghReady: false, pr: null }
  }

  const view = await runGh(['pr', 'view', '--json', 'url,state,number'], cwd, ghBin)

  if (!view.ok) {
    // gh exits non-zero when no PR exists for the branch — that's not an error.
    return { ghReady: true, pr: null }
  }

  try {
    const pr = JSON.parse(view.stdout)

    return { ghReady: true, pr: pr && pr.url ? { url: pr.url, state: pr.state, number: pr.number } : null }
  } catch {
    return { ghReady: true, pr: null }
  }
}

// Create a PR for the current branch (pushing first so gh has a remote ref),
// letting gh fill title/body from the commits. Returns the new PR url.
async function reviewCreatePr(repoPath, gitBin, ghBin, guard?: GitMutationGuardOptions) {
  const { cwd } = await resolveRepoCwd(repoPath, 'Review create PR')
  await assertSafeMutatingGitRepoPath(cwd, { ...(guard ?? {}), purpose: 'Review create PR' })

  await reviewPush(repoPath, gitBin, guard).catch(() => undefined)

  const created = await runGh(['pr', 'create', '--fill'], cwd, ghBin)

  if (!created.ok) {
    throw new Error('gh pr create failed (is gh installed and authenticated?)')
  }

  const url = created.stdout.trim().split('\n').filter(Boolean).pop() || ''

  return { url }
}

async function computeRepoStatus(cwd: string, gitBin) {
  // Session cwds can point at a deleted worktree for a moment (or forever in a
  // stale row). simple-git throws at construction time on a missing baseDir, so
  // fail soft and hide the coding rail instead of spamming IPC handler errors.
  try {
    const stat = await fs.stat(cwd)

    if (!stat.isDirectory()) {
      return null
    }
  } catch {
    return null
  }

  let git

  try {
    git = gitFor(cwd, gitBin)
  } catch {
    return null
  }

  // Run `git status` and cached default-branch lookup in parallel so we don't
  // pay sequential Windows process-spawn latency on every coding-rail refresh.
  // `simple-git` defaults bare `-u` to recursive `all`, which can make a
  // generated workspace consume gigabytes before the 200-row UI cap is
  // applied; `normal` reports each untracked directory as one entry.
  const [status, defaultBranch] = await Promise.all([
    git.status(['--untracked-files=normal']).catch(() => null),
    defaultBranchName(cwd, git).catch(() => null)
  ])

  if (!status) {
    // Not a repo / git unavailable / remote backend — don't pin a stale null
    // default branch entry if git is initialized here moments later.
    defaultBranchCache.delete(cwd)

    return null
  }

  const detached = typeof status.detached === 'boolean' ? status.detached : !status.current

  const files = status.files.map(file => ({
    path: resolveRenamePath(file.path),
    staged: isStaged(file),
    unstaged: Boolean(file.working_dir && file.working_dir !== ' ' && file.working_dir !== '?'),
    untracked: file.index === '?' || file.working_dir === '?',
    conflicted: file.index === 'U' || file.working_dir === 'U'
  }))

  const result = {
    repoRoot: cwd,
    branch: detached ? null : status.current || null,
    defaultBranch,
    detached,
    ahead: status.ahead || 0,
    behind: status.behind || 0,
    staged: files.filter(f => f.staged).length,
    unstaged: files.filter(f => f.unstaged).length,
    untracked: status.not_added.length,
    conflicted: status.conflicted.length,
    changed: files.length,
    added: 0,
    removed: 0,
    files: files.slice(0, 200)
  }

  // +/- vs HEAD (staged + unstaged tracked changes). Skip spawning `git diff`
  // entirely when there are zero tracked modifications (clean or untracked-only).
  const hasTrackedModifications = files.some(f => !f.untracked)

  if (hasTrackedModifications) {
    try {
      const summary = await git.diffSummary(['--numstat', 'HEAD'])
      result.added = summary.insertions
      result.removed = summary.deletions
    } catch {
      // No commits yet.
    }
  }

  // `git diff HEAD` ignores untracked files, so a turn that only creates new
  // files (the common case — a fresh module) showed +0 in the rail while the
  // review pane counted them. Fold top-level untracked file insertions into
  // `added`; directories reported by the compact `normal` scan intentionally
  // remain at zero rather than recursively walking their contents.
  if (status.not_added.length > 0) {
    try {
      const untracked = status.not_added.slice(0, 500)

      for (let i = 0; i < untracked.length; i += UNTRACKED_LINE_COUNT_CONCURRENCY) {
        const batch = await Promise.all(
          untracked.slice(i, i + UNTRACKED_LINE_COUNT_CONCURRENCY).map(relPath => untrackedInsertions(cwd, relPath))
        )

        result.added += batch.reduce((sum, n) => sum + n, 0)
      }
    } catch {
      // Best-effort: a probe failure just leaves untracked lines uncounted.
    }
  }

  return result
}

// Compact working-tree status for the composer coding rail: branch, ahead/behind,
// per-state change counts, +/- vs HEAD, and a capped changed-file list.
// Coalesced per `cwd` (single-flight) so concurrent bursts share one git run,
// without blind TTL reuse that would serve stale working-tree edits after a turn settles.
async function repoStatus(repoPath, gitBin) {
  let cwd

  try {
    ;({ cwd } = await resolveRepoCwd(repoPath, 'Repo status'))
  } catch {
    return null
  }

  const inflight = repoStatusInflight.get(cwd)

  if (inflight) {
    return inflight
  }

  const pending = computeRepoStatus(cwd, gitBin).finally(() => {
    repoStatusInflight.delete(cwd)
  })

  repoStatusInflight.set(cwd, pending)

  return pending
}

export {
  branchBase,
  fileDiffVsHead,
  gitFor,
  invalidateRepoStatusCache,
  repoStatus,
  resolveRenamePath,
  REVIEW_DIFF_MAX_CHARS,
  REVIEW_FILE_CAP,
  reviewCommit,
  reviewCommitContext,
  reviewCreatePr,
  reviewDiff,
  reviewList,
  reviewPush,
  reviewRevert,
  reviewRevParse,
  reviewShipInfo,
  reviewStage,
  reviewUnstage
}
