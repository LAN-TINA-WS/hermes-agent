const MAX_GIT_REF_LENGTH = 256
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/

/**
 * Validate a git branch/ref name (e.g. for `git fetch origin -- <branch>` or
 * `git worktree add -b <branch> <dir> <base>`). Rejects option-injection flags
 * (`-` prefix) and unsafe ref syntax.
 */
export function assertSafeGitBranchRef(rawRef: unknown, label = 'git ref'): string {
  const value = typeof rawRef === 'string' ? rawRef.trim() : ''

  if (!value || value !== rawRef || value.length > MAX_GIT_REF_LENGTH) {
    throw new Error(`Invalid ${label}`)
  }

  if (value.startsWith('-')) {
    throw new Error(`Invalid ${label}: must not start with "-"`)
  }

  if (
    CONTROL_OR_SPACE_RE.test(value) ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.startsWith('.') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('//') ||
    value.includes('@{') ||
    /[~^:?*[\\]/.test(value) ||
    value === '@'
  ) {
    throw new Error(`Invalid ${label}`)
  }

  for (const segment of value.split('/')) {
    if (!segment || segment.startsWith('.') || segment.endsWith('.lock')) {
      throw new Error(`Invalid ${label}`)
    }
  }

  return value
}

/**
 * Validate a git revision argument (commit SHA, branch, tag, `HEAD~1`, `HEAD^`)
 * passed to `git diff` / `git diffSummary`. Rejects option injection (`-` prefix),
 * range injection (`..`), and control/glob characters.
 */
export function assertSafeGitRevision(rawRef: unknown, label = 'git revision'): string {
  const value = typeof rawRef === 'string' ? rawRef.trim() : ''

  if (!value || value !== rawRef || value.length > MAX_GIT_REF_LENGTH) {
    throw new Error(`Invalid ${label}`)
  }

  if (value.startsWith('-')) {
    throw new Error(`Invalid ${label}: must not start with "-"`)
  }

  if (
    CONTROL_OR_SPACE_RE.test(value) ||
    value.startsWith('/') ||
    value.includes('..') ||
    value.includes('@{') ||
    /[:?*[\\]/.test(value)
  ) {
    throw new Error(`Invalid ${label}`)
  }

  return value
}
