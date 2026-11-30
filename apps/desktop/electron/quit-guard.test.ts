import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  type ActiveWork,
  createBeforeQuitController,
  mergeActiveWork,
  normalizeActiveWork,
  quitPromptFor
} from './quit-guard'

test('normalizeActiveWork drops junk and keeps the count at least the title count', () => {
  assert.deepEqual(normalizeActiveWork(null), { count: 0, titles: [] })
  assert.deepEqual(normalizeActiveWork({ count: 'many', titles: 'nope' }), { count: 0, titles: [] })
  assert.deepEqual(normalizeActiveWork({ count: -3, titles: ['  Fix login  ', '', 7] }), {
    count: 1,
    titles: ['Fix login']
  })
})

test('normalizeActiveWork keeps untitled sessions in the count', () => {
  assert.deepEqual(normalizeActiveWork({ count: 3, titles: ['Fix login'] }), { count: 3, titles: ['Fix login'] })
})

test('mergeActiveWork de-dupes a session two windows both report', () => {
  const merged = mergeActiveWork([
    { count: 2, titles: ['Fix login', 'Ship docs'] },
    { count: 1, titles: ['Fix login'] }
  ])

  assert.deepEqual(merged, { count: 2, titles: ['Fix login', 'Ship docs'] })
})

test('quitPromptFor stays out of the way when nothing is running', () => {
  assert.equal(quitPromptFor({ count: 0, titles: [] }, false), null)
})

test('quitPromptFor stays out of the way during an update handoff', () => {
  assert.equal(quitPromptFor({ count: 2, titles: ['Fix login'] }, true), null)
})

test('quitPromptFor names the running chats', () => {
  const prompt = quitPromptFor({ count: 2, titles: ['Fix login', 'Ship docs'] }, false)

  assert.ok(prompt)
  assert.equal(prompt.message, 'Hermes is still working on 2 chats.')
  assert.ok(prompt.detail.includes('• Fix login'))
  assert.ok(prompt.detail.includes('• Ship docs'))
})

test('quitPromptFor summarizes past the list cap and counts untitled work', () => {
  const prompt = quitPromptFor({ count: 9, titles: ['a', 'b', 'c', 'd', 'e', 'f'] }, false)

  assert.ok(prompt)
  assert.equal(prompt.message, 'Hermes is still working on 9 chats.')
  assert.ok(prompt.detail.includes('• d'))
  assert.ok(!prompt.detail.includes('• e'))
  assert.ok(prompt.detail.includes('• 5 more'))
})

test('quitPromptFor speaks singular for one chat', () => {
  const prompt = quitPromptFor({ count: 1, titles: [] }, false)

  assert.ok(prompt)
  assert.equal(prompt.message, 'Hermes is still working on 1 chat.')
  assert.ok(prompt.detail.includes('mid-turn'))
})

test('before-quit while quitPromptOpen prevents second quit without stacking dialogs or running sync teardown', async () => {
  let resolvePrompt!: (result: { response: number }) => void
  let promptCalls = 0
  let syncTeardowns = 0
  let retriggered = 0

  const controller = createBeforeQuitController({
    getActiveWork: () => ({ count: 1, titles: ['Chat A'] }) as ActiveWork,
    getParentWindow: () => ({ isDestroyed: () => false }),
    hasPendingSsh: () => false,
    isQuittingForHandoff: () => false,
    retriggerQuit: () => {
      retriggered += 1
    },
    runSshTeardown: async () => {},
    runSyncTeardown: () => {
      syncTeardowns += 1
    },
    showPrompt: () => {
      promptCalls += 1

      return new Promise(resolve => {
        resolvePrompt = resolve
      })
    }
  })

  let prevented1 = false
  let prevented2 = false

  controller.handleBeforeQuit({ preventDefault: () => (prevented1 = true) })
  controller.handleBeforeQuit({ preventDefault: () => (prevented2 = true) })

  assert.equal(prevented1, true)
  assert.equal(prevented2, true)
  assert.equal(promptCalls, 1)
  assert.equal(syncTeardowns, 0)
  assert.equal(controller.getState().quitPromptOpen, true)

  resolvePrompt({ response: 1 })
  await Promise.resolve()

  assert.equal(retriggered, 1)
  assert.equal(controller.getState().quitConfirmedWithActiveWork, true)

  let prevented3 = false

  controller.handleBeforeQuit({ preventDefault: () => (prevented3 = true) })
  assert.equal(prevented3, false)
  assert.equal(syncTeardowns, 1)
})

test('before-quit async SSH teardown returns early without falling through to sync teardown, then runs sync teardown once on retrigger', async () => {
  const events: string[] = []
  let resolveSsh!: () => void

  const controller = createBeforeQuitController({
    getActiveWork: () => ({ count: 0, titles: [] }),
    getParentWindow: () => ({ isDestroyed: () => false }),
    hasPendingSsh: () => true,
    isQuittingForHandoff: () => false,
    retriggerQuit: () => {
      events.push('retriggerQuit')
      let preventedOnRetrigger = false

      controller.handleBeforeQuit({ preventDefault: () => (preventedOnRetrigger = true) })
      events.push(`retriggerPrevented:${preventedOnRetrigger}`)
    },
    runSshTeardown: () => {
      events.push('sshTeardown:start')

      return new Promise<void>(resolve => {
        resolveSsh = () => {
          events.push('sshTeardown:done')
          resolve()
        }
      })
    },
    runSyncTeardown: () => {
      events.push('syncTeardown')
    },
    showPrompt: async () => ({ response: 1 })
  })

  let prevented = false

  controller.handleBeforeQuit({ preventDefault: () => (prevented = true) })
  assert.equal(prevented, true)
  assert.deepEqual(events, ['sshTeardown:start'])

  resolveSsh()
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.deepEqual(events, [
    'sshTeardown:start',
    'sshTeardown:done',
    'retriggerQuit',
    'syncTeardown',
    'retriggerPrevented:false'
  ])
})

test('before-quit still sets sshQuitTeardownDone and retriggers quit if SSH teardown rejects', async () => {
  let syncTeardowns = 0

  const controller = createBeforeQuitController({
    getActiveWork: () => ({ count: 0, titles: [] }),
    getParentWindow: () => ({ isDestroyed: () => false }),
    hasPendingSsh: () => true,
    isQuittingForHandoff: () => false,
    retriggerQuit: () => {
      controller.handleBeforeQuit({ preventDefault: () => {} })
    },
    runSshTeardown: async () => {
      throw new Error('ssh close failed')
    },
    runSyncTeardown: () => {
      syncTeardowns += 1
    },
    showPrompt: async () => ({ response: 1 })
  })

  controller.handleBeforeQuit({ preventDefault: () => {} })
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(controller.getState().sshQuitTeardownDone, true)
  assert.equal(syncTeardowns, 1)
})

test('before-quit while async SSH teardown is in flight prevents quit without starting duplicate SSH teardown or retriggering twice', async () => {
  let sshStartCount = 0
  let retriggered = 0
  let syncTeardowns = 0
  let resolveSsh!: () => void

  const controller = createBeforeQuitController({
    getActiveWork: () => ({ count: 0, titles: [] }),
    getParentWindow: () => ({ isDestroyed: () => false }),
    hasPendingSsh: () => true,
    isQuittingForHandoff: () => false,
    retriggerQuit: () => {
      retriggered += 1
      controller.handleBeforeQuit({ preventDefault: () => {} })
    },
    runSshTeardown: () => {
      sshStartCount += 1

      return new Promise<void>(resolve => {
        resolveSsh = resolve
      })
    },
    runSyncTeardown: () => {
      syncTeardowns += 1
    },
    showPrompt: async () => ({ response: 1 })
  })

  let prevented1 = false
  let prevented2 = false

  controller.handleBeforeQuit({ preventDefault: () => (prevented1 = true) })
  controller.handleBeforeQuit({ preventDefault: () => (prevented2 = true) })

  assert.equal(prevented1, true)
  assert.equal(prevented2, true)
  assert.equal(sshStartCount, 1)
  assert.equal(retriggered, 0)
  assert.equal(syncTeardowns, 0)
  assert.equal(controller.getState().sshQuitTeardownInFlight, true)
  assert.equal(controller.getState().sshQuitTeardownDone, false)

  resolveSsh()
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(sshStartCount, 1)
  assert.equal(retriggered, 1)
  assert.equal(syncTeardowns, 1)
  assert.equal(controller.getState().sshQuitTeardownInFlight, false)
  assert.equal(controller.getState().sshQuitTeardownDone, true)
})

test('quitPromptFor localizes copy into Chinese when locale is zh', () => {
  const prompt = quitPromptFor({ count: 2, titles: ['修复登录', '发布文档'] }, false, 'zh')

  assert.ok(prompt)
  assert.match(prompt.message, /2 个对话/)
  assert.ok(prompt.detail.includes('修复登录'))
  assert.ok(prompt.detail.includes('发布文档'))
})

test('before-quit falls back to parentless prompt when parent window is hidden or absent', async () => {
  const seenParents: Array<unknown> = []
  let retriggered = 0

  const controller = createBeforeQuitController({
    getActiveWork: () => ({ count: 1, titles: ['Running Task'] }),
    getParentWindow: () => ({ isDestroyed: () => false, isVisible: () => false }),
    hasPendingSsh: () => false,
    isQuittingForHandoff: () => false,
    retriggerQuit: () => {
      retriggered += 1
    },
    runSshTeardown: async () => {},
    runSyncTeardown: () => {},
    showPrompt: async parent => {
      seenParents.push(parent)

      return { response: 1 }
    }
  })

  let prevented = false

  controller.handleBeforeQuit({ preventDefault: () => (prevented = true) })
  await Promise.resolve()

  assert.equal(prevented, true)
  assert.deepEqual(seenParents, [null])
  assert.equal(retriggered, 1)
})

test('heldQuitForActiveWork uses visible preferredParent on Windows close interception', async () => {
  const visibleWin = { id: 'main', isDestroyed: () => false, isVisible: () => true }
  const seenParents: Array<unknown> = []

  const controller = createBeforeQuitController({
    getActiveWork: () => ({ count: 1, titles: ['Active chat'] }),
    getParentWindow: () => null,
    hasPendingSsh: () => false,
    isQuittingForHandoff: () => false,
    retriggerQuit: () => {},
    runSshTeardown: async () => {},
    runSyncTeardown: () => {},
    showPrompt: async parent => {
      seenParents.push(parent)

      return { response: 0 }
    }
  })

  let prevented = false
  const held = controller.heldQuitForActiveWork({ preventDefault: () => (prevented = true) }, visibleWin)

  await Promise.resolve()

  assert.equal(held, true)
  assert.equal(prevented, true)
  assert.deepEqual(seenParents, [visibleWin])
})
