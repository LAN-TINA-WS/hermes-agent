import assert from 'node:assert/strict'

import { afterEach, test } from 'vitest'

import { bootstrapStageLabel, describeBootstrapFailure, missingInstallPartMessage } from './bootstrap-failure-copy'
import {
  ELECTRON_I18N_KEYS,
  getElectronLocale,
  htmlDirForLocale,
  normalizeElectronLocale,
  setElectronLocale,
  SUPPORTED_ELECTRON_LOCALES,
  tElectron
} from './i18n'
import { adoptShellPreference, shellMessages } from './shell-wording'
import { SHELL_CHOICE_KEY } from './window-chrome'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

afterEach(() => {
  setElectronLocale('en')
  adoptShellPreference(null)
})

test('normalizeElectronLocale resolves all 5 supported locales, regional aliases, and falls back to en', () => {
  assert.equal(normalizeElectronLocale('en'), 'en')
  assert.equal(normalizeElectronLocale('en-US'), 'en')
  assert.equal(normalizeElectronLocale('zh'), 'zh')
  assert.equal(normalizeElectronLocale('zh-CN'), 'zh')
  assert.equal(normalizeElectronLocale('zh_Hans'), 'zh')
  assert.equal(normalizeElectronLocale('zh-TW'), 'zh-hant')
  assert.equal(normalizeElectronLocale('zh-HK'), 'zh-hant')
  assert.equal(normalizeElectronLocale('zh-Hant'), 'zh-hant')
  assert.equal(normalizeElectronLocale('ja'), 'ja')
  assert.equal(normalizeElectronLocale('ja-JP'), 'ja')
  assert.equal(normalizeElectronLocale('ar'), 'ar')
  assert.equal(normalizeElectronLocale('ar-SA'), 'ar')
  assert.equal(normalizeElectronLocale('fr-FR'), 'en')
  assert.equal(normalizeElectronLocale(''), 'en')
  assert.equal(normalizeElectronLocale(null), 'en')
})

test('every Electron i18n key is populated across all 5 locales with matching placeholders and zero emoji', () => {
  const placeholderNames = (text: string) =>
    [...text.matchAll(/\{(\w+)\}/g)]
      .map(m => m[1])
      .sort()
      .join(',')

  for (const key of ELECTRON_I18N_KEYS) {
    const enValue = tElectron(key, undefined, 'en')
    const expectedPlaceholders = placeholderNames(enValue)

    assert.ok(enValue.length > 0, `empty en value for ${key}`)

    for (const locale of SUPPORTED_ELECTRON_LOCALES) {
      const value = tElectron(key, undefined, locale)

      assert.ok(value.length > 0, `empty ${locale} value for ${key}`)
      assert.equal(
        placeholderNames(value),
        expectedPlaceholders,
        `placeholder mismatch for ${key} in ${locale}`
      )
      assert.equal(EMOJI_RE.test(value), false, `emoji forbidden in ${key} (${locale}): ${value}`)
    }
  }
})

test('setElectronLocale updates active locale, interpolates variables, and drives bootstrap & shell wording', () => {
  assert.equal(getElectronLocale(), 'en')
  assert.equal(htmlDirForLocale(), 'ltr')

  setElectronLocale('zh-CN')
  assert.equal(getElectronLocale(), 'zh')
  assert.equal(tElectron('menu.copy'), '复制')
  assert.equal(tElectron('quitGuard.keepRunning'), '继续运行')
  assert.equal(tElectron('quitGuard.quitAnyway'), '仍然退出')
  assert.equal(tElectron('boot.usingBackend', { label: 'Local Hermes' }), '正在使用 Local Hermes')

  assert.equal(bootstrapStageLabel('python'), 'Python 运行时')
  assert.match(describeBootstrapFailure('python', 'exit 1'), /Python 运行时/)
  assert.match(missingInstallPartMessage('venv missing'), /修复安装/)

  adoptShellPreference({ [SHELL_CHOICE_KEY]: 'true' })
  assert.equal(shellMessages.oauthWindowTitle(), '登录到 Hermes')
  assert.match(shellMessages.remoteSessionExpired(), /主机/)

  adoptShellPreference({ [SHELL_CHOICE_KEY]: 'false' })
  assert.equal(shellMessages.oauthWindowTitle(), '登录到 Hermes 网关')
  assert.match(shellMessages.remoteSessionExpired(), /网关/)

  setElectronLocale('ar-EG')
  assert.equal(getElectronLocale(), 'ar')
  assert.equal(htmlDirForLocale(), 'rtl')
})
