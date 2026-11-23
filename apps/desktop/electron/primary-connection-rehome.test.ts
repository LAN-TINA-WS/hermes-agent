import assert from 'node:assert/strict'
import { test } from 'vitest'

import { rehomePrimaryConnection } from './primary-connection-rehome'

for (const mode of ['remote', 'cloud', 'ssh']) {
  test(`rehomePrimaryConnection clears bootstrap failure and resumes first-run for mode=${mode}`, async () => {
    let cleared = false
    let tornDown = false
    let notified = false

    const res = await rehomePrimaryConnection({
      clearLocalBootstrapFailure: () => {
        cleared = true
      },
      mode,
      notifyConnectionApplied: () => {
        notified = true
      },
      resumeFirstRunRemote: () => true,
      teardownPrimaryBackend: async () => {
        tornDown = true
      }
    })

    assert.equal(cleared, true)
    assert.deepEqual(res, { resumedFirstRunRemote: true })
    assert.equal(tornDown, false)
    assert.equal(notified, false)
  })
}

test('rehomePrimaryConnection tears down and notifies for mode=local without clearing bootstrap failure', async () => {
  let cleared = false
  let tornDown = false
  let notified = false

  const res = await rehomePrimaryConnection({
    clearLocalBootstrapFailure: () => {
      cleared = true
    },
    mode: 'local',
    notifyConnectionApplied: () => {
      notified = true
    },
    resumeFirstRunRemote: () => true,
    teardownPrimaryBackend: async () => {
      tornDown = true
    }
  })

  assert.equal(cleared, false)
  assert.deepEqual(res, { resumedFirstRunRemote: false })
  assert.equal(tornDown, true)
  assert.equal(notified, true)
})
