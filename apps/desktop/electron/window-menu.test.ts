import assert from 'node:assert/strict'

import { afterEach, test } from 'vitest'

import { setElectronLocale } from './i18n'
import { windowMenuTemplate } from './window-menu'

afterEach(() => {
  setElectronLocale('en')
})

test('macOS registers the native Window menu so AppKit window commands remain available', () => {
  const menu = windowMenuTemplate(true)

  assert.equal(menu.role, 'windowMenu')
  assert.deepEqual(
    menu.submenu.map(item => item.role),
    ['minimize', 'zoom', 'front']
  )
})

test('non-macOS keeps the explicit cross-platform Window menu', () => {
  const menu = windowMenuTemplate(false)

  assert.equal(menu.label, 'Window')
  assert.deepEqual(
    menu.submenu.map(item => item.role),
    ['minimize', undefined]
  )
  assert.equal(menu.submenu[1].label, 'Close')
})

test('localizes Window menu labels when Electron locale is Simplified Chinese', () => {
  setElectronLocale('zh')

  const winMenu = windowMenuTemplate(false)
  assert.equal(winMenu.label, '窗口')
  assert.equal(winMenu.submenu[0].label, '最小化')
  assert.equal(winMenu.submenu[1].label, '关闭')

  const macMenu = windowMenuTemplate(true)
  assert.equal(macMenu.label, '窗口')
  assert.equal(macMenu.submenu[1].label, '缩放')
})
