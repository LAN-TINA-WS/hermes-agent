import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  buildWslOpenExternalCommand,
  classifyFileUrlOpen,
  isAllowedWindowNavigation,
  isExecutableFilePath,
  isUncFileUrl,
  sanitizeWebviewAttachment
} from './external-url-guard'

test('buildWslOpenExternalCommand avoids cmd.exe shell and preserves query parameters safely', () => {
  const cmd = buildWslOpenExternalCommand('https://example.com/search?a=1&b=2&calc.exe#&whoami')
  assert.ok(cmd)
  assert.equal(cmd.command, 'rundll32.exe')
  assert.deepEqual(cmd.args, ['url.dll,FileProtocolHandler', 'https://example.com/search?a=1&b=2&calc.exe#&whoami'])
})

test('buildWslOpenExternalCommand rejects non-http/https/mailto protocols and control chars', () => {
  assert.equal(buildWslOpenExternalCommand('file:///C:/Windows/System32/cmd.exe'), null)
  assert.equal(buildWslOpenExternalCommand('javascript:alert(1)'), null)
  assert.equal(buildWslOpenExternalCommand('https://example.com/\nwhoami'), null)
})

test('classifyFileUrlOpen blocks UNC hosts and reveals executable files instead of running them', () => {
  const unc = classifyFileUrlOpen('file://attacker.evil/share/payload.pdf', () => '\\\\attacker.evil\\share\\payload.pdf')
  assert.deepEqual(unc, { action: 'deny', reason: 'unc-host' })
  assert.equal(isUncFileUrl(new URL('file://attacker.evil/share/a.txt')), true)
  assert.equal(isUncFileUrl(new URL('file://localhost/C:/tmp/a.txt')), false)

  const exe = classifyFileUrlOpen('file:///C:/Users/me/Downloads/run.bat ', () => 'C:\\Users\\me\\Downloads\\run.bat ')
  assert.deepEqual(exe, {
    action: 'reveal',
    localPath: 'C:\\Users\\me\\Downloads\\run.bat ',
    reason: 'executable-extension'
  })

  assert.equal(isExecutableFilePath('C:\\tmp\\evil.ps1.'), true)
  assert.equal(isExecutableFilePath('C:\\tmp\\evil.exe::$DATA'), true)
  assert.equal(isExecutableFilePath('C:\\tmp\\evil.ps1.:$DATA'), true)
  assert.equal(isExecutableFilePath('C:\\tmp\\report.pdf'), false)

  const pdf = classifyFileUrlOpen('file:///C:/Users/me/report.pdf', () => 'C:\\Users\\me\\report.pdf')
  assert.deepEqual(pdf, { action: 'open', localPath: 'C:\\Users\\me\\report.pdf' })
})

test('isAllowedWindowNavigation enforces exact dev origin or exact packaged index.html', () => {
  assert.equal(
    isAllowedWindowNavigation('http://127.0.0.1:5174/#/chat', { devServer: 'http://127.0.0.1:5174/' }),
    true
  )
  assert.equal(
    isAllowedWindowNavigation('http://127.0.0.1:5174.evil.com/index.html', { devServer: 'http://127.0.0.1:5174/' }),
    false
  )

  const idx = '/opt/hermes/dist/index.html'
  assert.equal(
    isAllowedWindowNavigation('file:///opt/hermes/dist/index.html?win=session#/', {
      platform: 'linux',
      rendererIndexPath: idx
    }),
    true
  )
  assert.equal(
    isAllowedWindowNavigation('file:///tmp/malicious.html', {
      platform: 'linux',
      rendererIndexPath: idx
    }),
    false
  )
})

test('sanitizeWebviewAttachment strips unsafe webPreferences and restricts guest src protocol', () => {
  let prevented = false
  const event = {
    preventDefault() {
      prevented = true
    }
  }
  const prefs: Record<string, any> = {
    allowRunningInsecureContent: true,
    contextIsolation: false,
    enableBlinkFeatures: 'MojoJS',
    nodeIntegration: true,
    preload: '/tmp/evil-preload.js',
    sandbox: false,
    webSecurity: false
  }

  const allowed = sanitizeWebviewAttachment(event, prefs, { src: 'https://example.com/docs' })
  assert.equal(allowed, true)
  assert.equal(prevented, false)
  assert.equal('preload' in prefs, false)
  assert.equal('enableBlinkFeatures' in prefs, false)
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.webSecurity, true)
  assert.equal(prefs.sandbox, true)
  assert.equal(prefs.allowRunningInsecureContent, false)

  let blockedPrevented = false
  const blocked = sanitizeWebviewAttachment(
    {
      preventDefault() {
        blockedPrevented = true
      }
    },
    {},
    { src: 'file:///etc/passwd' }
  )
  assert.equal(blocked, false)
  assert.equal(blockedPrevented, true)
})
