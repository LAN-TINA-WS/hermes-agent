import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, test } from 'vitest'

import { checkDesktopBuildArtifacts } from '../scripts/assert-dist-built.mjs'

import {
  ELECTRON_I18N_KEYS,
  getElectronLocale,
  htmlDirForLocale,
  normalizeElectronLocale,
  setElectronLocale,
  SUPPORTED_ELECTRON_LOCALES,
  tElectron
} from './i18n'
import { buildNativeLoginDoneHtml } from './native-oauth-login'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

afterEach(() => {
  setElectronLocale('en')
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

test('setElectronLocale updates active locale, interpolates variables, and drives RTL/HTML output', () => {
  assert.equal(getElectronLocale(), 'en')
  assert.equal(htmlDirForLocale(), 'ltr')

  setElectronLocale('zh-CN')
  assert.equal(getElectronLocale(), 'zh')
  assert.equal(tElectron('menu.copy'), '复制')
  assert.equal(tElectron('quitGuard.keepRunning'), '继续运行')
  assert.equal(tElectron('quitGuard.quitAnyway'), '仍然退出')
  assert.equal(tElectron('boot.usingBackend', { label: 'Local Hermes' }), '正在使用 Local Hermes')

  const zhHtml = buildNativeLoginDoneHtml()
  assert.match(zhHtml, /<html lang="zh" dir="ltr">/)
  assert.match(zhHtml, /登录成功/)

  setElectronLocale('ar-EG')
  assert.equal(getElectronLocale(), 'ar')
  assert.equal(htmlDirForLocale(), 'rtl')
  const arHtml = buildNativeLoginDoneHtml()
  assert.match(arHtml, /<html lang="ar" dir="rtl">/)
})

test('checkDesktopBuildArtifacts validates main, preload, node-pty, and install-stamp.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-dist-check-'))

  try {
    const missingAll = checkDesktopBuildArtifacts(root)
    assert.equal(missingAll.ok, false)

    fs.mkdirSync(path.join(root, 'dist', 'assets'), { recursive: true })
    fs.writeFileSync(path.join(root, 'dist', 'index.html'), '<html></html>', 'utf8')
    fs.writeFileSync(path.join(root, 'dist', 'assets', 'index.js'), 'console.log(1)', 'utf8')

    // Missing main/preload/node-pty/install-stamp must fail.
    const partial = checkDesktopBuildArtifacts(root)
    assert.equal(partial.ok, false)
    assert.match(String(partial.error), /electron-main\.mjs/)

    fs.writeFileSync(path.join(root, 'dist', 'electron-main.mjs'), 'export {}', 'utf8')
    fs.writeFileSync(path.join(root, 'dist', 'electron-preload.js'), 'module.exports = {}', 'utf8')
    fs.mkdirSync(path.join(root, 'dist', 'node_modules', 'node-pty'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'dist', 'node_modules', 'node-pty', 'package.json'),
      '{"name":"node-pty"}',
      'utf8'
    )
    fs.mkdirSync(path.join(root, 'build'), { recursive: true })
    fs.writeFileSync(path.join(root, 'build', 'install-stamp.json'), '{"commit":"abc1234"}', 'utf8')

    const complete = checkDesktopBuildArtifacts(root)
    assert.equal(complete.ok, true)
  } finally {
    fs.rmSync(root, { force: true, recursive: true })
  }
})
