/**
 * backend-probes.ts
 *
 * Cheap "does this candidate backend actually work" checks used by
 * resolveHermesBackend (main.ts). The resolver walks a ladder of
 * candidates -- bootstrap marker, `hermes` on PATH, system Python with
 * hermes_cli installed -- and historically returned the first candidate
 * whose binary existed on disk. That assumption breaks when a user has
 * a pre-installed Python 3.11-3.13 (so findSystemPython() returns a
 * path) but no hermes_cli in its site-packages: the resolver hands back
 * a backend the spawn step can't actually run, and the user gets a
 * dead-on-arrival "ModuleNotFoundError: No module named 'hermes_cli'"
 * instead of the first-launch installer.
 *
 * These probes give the resolver a way to verify a candidate before
 * trusting it. Failure (non-zero exit, exception, timeout) means "skip
 * this rung, try the next one"; success means "spawn this for real."
 * Falling off the bottom of the ladder lands on the bootstrap-needed
 * sentinel, which is exactly what we want when nothing pre-existing
 * actually works.
 *
 * Both probes are deliberately fast and forgiving:
 *   - default 15s timeout (5s was too short on cold Windows disks / AV;
 *     issue #61764 death-loop) with HERMES_PROBE_TIMEOUT_MS override
 *   - one automatic retry after a timeout before declaring the runtime dead
 *   - stdio ignored (we only care about exit code; stdout/stderr are
 *     not surfaced to the user, just to recentHermesLog for forensics
 *     via the caller's catch block if it chooses)
 *   - any throw -> false (never propagate -- resolver wants a boolean)
 *
 * Kept in a standalone ts module so it can be unit-tested with
 * `node --test` without dragging in the electron runtime (same pattern
 * as bootstrap-platform.ts and hardening.ts).
 */

import { execFileSync } from 'node:child_process'

/** Default probe budget. 5s false-negativeed healthy Windows cold starts (#61764). */
const DEFAULT_PROBE_TIMEOUT_MS = 15_000

/**
 * Resolve the backend probe timeout (ms).
 * Honours HERMES_PROBE_TIMEOUT_MS when it parses as a positive integer.
 */
function resolveProbeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HERMES_PROBE_TIMEOUT_MS

  if (raw == null || raw === '') {
    return DEFAULT_PROBE_TIMEOUT_MS
  }

  const n = Number.parseInt(String(raw), 10)

  if (!Number.isFinite(n) || n <= 0) {
    return DEFAULT_PROBE_TIMEOUT_MS
  }

  // Clamp absurd values (ms) so a typo can't hang startup forever.
  return Math.min(n, 120_000)
}

const PROBE_TIMEOUT_MS = resolveProbeTimeoutMs()

// Windows process termination status codes observed during OS shutdown /
// logoff / console teardown when synchronous probes are forcefully killed:
//   0x40010004 (1073807364) — DBG_TERMINATE_PROCESS
//   0xC000013A (3221225786 / -1073741510) — STATUS_CONTROL_C_EXIT
//   0xC0000142 (3221225794 / -1073741502) — STATUS_DLL_INIT_FAILED
const WINDOWS_TRANSIENT_TERMINATION_STATUSES = new Set([
  0x40010004,
  0xc000013a,
  -1073741510,
  0xc0000142,
  -1073741502
])

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false
  }

  const e = err as { code?: string; killed?: boolean; signal?: string }

  if (e.killed === true) {
    return true
  }

  if (e.code === 'ETIMEDOUT') {
    return true
  }

  // Node marks timed-out execFileSync with SIGTERM on some platforms.
  if (e.signal === 'SIGTERM') {
    return true
  }

  return false
}

/**
 * True when a probe failure indicates a transient interruption (timeout,
 * signal kill, or OS shutdown termination) rather than a genuinely missing
 * binary or broken Python import.
 */
function isTransientProbeError(err: unknown): boolean {
  if (isTimeoutError(err)) {
    return true
  }

  if (!err || typeof err !== 'object') {
    return false
  }

  const e = err as { signal?: string | null; status?: number | null }

  if (typeof e.signal === 'string' && e.signal.length > 0) {
    return true
  }

  if (typeof e.status === 'number' && WINDOWS_TRANSIENT_TERMINATION_STATUSES.has(e.status)) {
    return true
  }

  return false
}

export interface ProbeOutcome {
  ok: boolean
  reason?: string
  transient: boolean
}

function describeProbeError(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return String(err ?? 'unknown error')
  }

  const e = err as { code?: string; message?: string; signal?: string | null; status?: number | null }
  const parts: string[] = []

  if (e.code) {
    parts.push(`code=${e.code}`)
  }

  if (e.signal) {
    parts.push(`signal=${e.signal}`)
  }

  if (typeof e.status === 'number') {
    parts.push(`status=${e.status}`)
  }

  return parts.length > 0 ? parts.join(', ') : e.message || 'probe failed'
}

/**
 * Run execFileSync; on timeout only, retry once before failing.
 * Non-timeout failures (ENOENT, non-zero exit) fail immediately.
 */
function execProbeSync(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio: 'ignore'
    timeout: number
    shell?: boolean
    windowsHide?: boolean
    windowsVerbatimArguments?: boolean
  }
): void {
  try {
    execFileSync(command, args, options)
  } catch (err) {
    if (!isTimeoutError(err)) {
      throw err
    }

    // One cold-cache / AV miss should not force hermes-setup --update (#61764).
    execFileSync(command, args, options)
  }
}

/**
 * Return the Python snippet used to verify Hermes can import far enough to
 * launch the CLI. Kept exported for tests so dependency regressions are
 * caught without needing a real broken venv fixture.
 *
 * @returns {string}
 */
function hermesRuntimeImportProbe() {
  return 'import yaml; import dotenv; import hermes_cli.config'
}

/**
 * Return true iff the Hermes runtime import probe exits 0.
 *
 * Used to gate the "fallback to system Python with hermes_cli installed"
 * rung of resolveHermesBackend. Without this, a system Python 3.11-3.13
 * registered in PEP 514 makes findSystemPython() succeed regardless of
 * whether hermes_cli has actually been pip-installed into its
 * site-packages -- and the resolver returns a backend that immediately
 * dies on spawn.
 *
 * The probe intentionally imports hermes_cli.config, not just the top-level
 * package: a broken/empty Windows launcher venv can still see the source tree
 * through PYTHONPATH but lack PyYAML, then die on the first real CLI import.
 *
 * @param {string} pythonPath - Absolute path to a python.exe / python.
 * @param {object} [opts.env] - Additional environment for the probe.
 * @returns {boolean}
 */
function probeHermesCliImport(pythonPath: string, opts: { env?: Record<string, string> } = {}): ProbeOutcome {
  if (!pythonPath) {
    return { ok: false, transient: false, reason: 'missing python path' }
  }

  try {
    execProbeSync(pythonPath, ['-c', hermesRuntimeImportProbe()], {
      env: { ...process.env, ...(opts.env || {}) },
      stdio: 'ignore',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true
    })

    return { ok: true, transient: false }
  } catch (err) {
    return { ok: false, transient: isTransientProbeError(err), reason: describeProbeError(err) }
  }
}

function canImportHermesCli(pythonPath: string, opts: { env?: Record<string, string> } = {}) {
  return probeHermesCliImport(pythonPath, opts).ok
}

/**
 * Return true iff `<hermesCommand> --version` exits 0.
 *
 * Used to gate the "existing `hermes` on PATH" rung. Without this, a
 * stale hermes.cmd shim left behind by an uninstalled pip install (or
 * a half-built venv whose `hermes` entry-point points at a deleted
 * Python) survives findOnPath() and gets selected as the backend.
 *
 * We intentionally avoid invoking the command with the dashboard args
 * here -- `--version` is the cheapest "is this binary alive" smoke
 * test that every hermes_cli entry-point has supported since 0.1.
 *
 * @param {string} hermesCommand - Resolved absolute path to a hermes
 *   executable (or an interpreter+script wrapper).
 * @param {boolean} [opts.shell] - Whether to run through a shell. For
 *   .cmd/.bat shims on Windows execFileSync needs shell:true to find
 *   the cmd interpreter; mirrors the same flag isCommandScript() drives
 *   in resolveHermesBackend.
 * @returns {boolean}
 */
/**
 * An explicit desktop backend command is a deployment contract, not a PATH
 * discovery candidate. In particular, the Nix desktop wrapper points this at
 * its immutable, matching Hermes package; it must never fall through to the
 * mutable install-script bootstrap path if a best-effort probe is slow.
 */
function shouldTrustHermesOverride(hermesOverride?: string) {
  return typeof hermesOverride === 'string' && hermesOverride.trim().length > 0
}

function probeHermesCliVersion(hermesCommand: string, opts?: { shell?: boolean }): ProbeOutcome {
  if (!hermesCommand) {
    return { ok: false, transient: false, reason: 'missing command' }
  }

  try {
    if (process.platform === 'win32' && opts?.shell) {
      // `execFileSync(cmdPath, ['--version'], { shell: true })` splits paths
      // containing spaces (e.g. `C:\Program Files\...\hermes.cmd`). Invoke
      // `cmd.exe /d /s /c "\"<path>\" --version"` with verbatim arguments.
      const comSpec = process.env.ComSpec || 'cmd.exe'
      const safeCmd = hermesCommand.replace(/"/g, '')

      execProbeSync(comSpec, ['/d', '/s', '/c', `""${safeCmd}" --version"`], {
        stdio: 'ignore',
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        windowsVerbatimArguments: true
      })
    } else {
      execProbeSync(hermesCommand, ['--version'], {
        stdio: 'ignore',
        timeout: PROBE_TIMEOUT_MS,
        shell: Boolean(opts?.shell),
        windowsHide: true
      })
    }

    return { ok: true, transient: false }
  } catch (err) {
    return { ok: false, transient: isTransientProbeError(err), reason: describeProbeError(err) }
  }
}

function verifyHermesCli(hermesCommand: string, opts?: { shell?: boolean }) {
  return probeHermesCliVersion(hermesCommand, opts).ok
}

export {
  canImportHermesCli,
  DEFAULT_PROBE_TIMEOUT_MS,
  execProbeSync,
  hermesRuntimeImportProbe,
  isTransientProbeError,
  PROBE_TIMEOUT_MS,
  probeHermesCliImport,
  probeHermesCliVersion,
  resolveProbeTimeoutMs,
  shouldTrustHermesOverride,
  verifyHermesCli
}
