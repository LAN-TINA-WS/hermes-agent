import assert from 'node:assert/strict'
import { test } from 'vitest'

import { assertSafeGitBranchRef, assertSafeGitRevision } from './git-ref-validation'

test('assertSafeGitBranchRef accepts normal branch names and rejects option/path injection', () => {
  assert.equal(assertSafeGitBranchRef('origin/main'), 'origin/main')
  assert.equal(assertSafeGitBranchRef('feat/my-branch_1'), 'feat/my-branch_1')

  assert.throws(() => assertSafeGitBranchRef('--upload-pack=calc.exe'), /must not start with "-"/)
  assert.throws(() => assertSafeGitBranchRef('-q'), /must not start with "-"/)
  assert.throws(() => assertSafeGitBranchRef('origin/../../HEAD'), /Invalid/)
  assert.throws(() => assertSafeGitBranchRef('main@{0}'), /Invalid/)
  assert.throws(() => assertSafeGitBranchRef('branch name'), /Invalid/)
})

test('assertSafeGitRevision accepts commits/revisions and rejects option or range injection', () => {
  assert.equal(assertSafeGitRevision('abc123def'), 'abc123def')
  assert.equal(assertSafeGitRevision('HEAD~2'), 'HEAD~2')
  assert.equal(assertSafeGitRevision('origin/main'), 'origin/main')

  assert.throws(() => assertSafeGitRevision('--output=C:/evil.txt'), /must not start with "-"/)
  assert.throws(() => assertSafeGitRevision('a..b'), /Invalid/)
  assert.throws(() => assertSafeGitRevision('HEAD@{1}'), /Invalid/)
})
