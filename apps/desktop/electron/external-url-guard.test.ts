import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  buildWslOpenExternalCommand,
  classifyFileUrlOpen,
  isAllowedWindowNavigation,
  isExecutableFilePath,
  isUncFileUrl,
  sanitizeWebviewAttachment,
  shouldAllowMediaPermissionCheck,
  shouldAllowMediaPermissionRequest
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
  const unc = classifyFileUrlOpen(
    'file://attacker.evil/share/payload.pdf',
    () => '\\\\attacker.evil\\share\\payload.pdf'
  )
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
  assert.equal(isAllowedWindowNavigation('http://127.0.0.1:5174/#/chat', { devServer: 'http://127.0.0.1:5174/' }), true)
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

test('media and fullscreen permission guards allow only trusted main-frame renderer and deny webviews/subframes', () => {
  const devOpts = { devServer: 'http://127.0.0.1:5174' }
  const packagedOpts = { platform: 'win32' as const, rendererIndexPath: 'C:\\App\\dist\\index.html' }

  const trustedDevWc = {
    getType: () => 'window',
    getURL: () => 'http://127.0.0.1:5174/#/chat',
    isDestroyed: () => false
  }
  const trustedPkgWc = {
    getType: () => 'window',
    getURL: () => 'file:///C:/App/dist/index.html?win=secondary#/s1',
    isDestroyed: () => false
  }
  const webviewWc = { getType: () => 'webview', getURL: () => 'https://evil.example/cam', isDestroyed: () => false }
  const spoofedWebviewWc = {
    getType: () => 'webview',
    getURL: () => 'http://127.0.0.1:5174/',
    isDestroyed: () => false
  }
  const previewWc = {
    getType: () => 'window',
    getURL: () => 'file:///C:/Users/me/preview.html',
    isDestroyed: () => false
  }

  // Trusted dev & packaged main-frame renderer requests/checks succeed.
  assert.equal(
    shouldAllowMediaPermissionRequest(
      trustedDevWc,
      'media',
      { isMainFrame: true, mediaTypes: ['audio'], requestingUrl: 'http://127.0.0.1:5174/#/chat' },
      devOpts
    ),
    true
  )
  assert.equal(
    shouldAllowMediaPermissionRequest(
      trustedPkgWc,
      'fullscreen',
      { isMainFrame: true, requestingUrl: 'file:///C:/App/dist/index.html' },
      packagedOpts
    ),
    true
  )
  assert.equal(
    shouldAllowMediaPermissionCheck(
      trustedPkgWc,
      'media',
      'file://',
      { isMainFrame: true, requestingUrl: 'file:///C:/App/dist/index.html' },
      packagedOpts
    ),
    true
  )

  // Webviews are unconditionally denied, even if pointing at dev origin.
  assert.equal(
    shouldAllowMediaPermissionRequest(
      webviewWc,
      'media',
      { isMainFrame: true, mediaTypes: ['video'], requestingUrl: 'https://evil.example/cam' },
      devOpts
    ),
    false
  )
  assert.equal(
    shouldAllowMediaPermissionCheck(
      spoofedWebviewWc,
      'audioCapture',
      'http://127.0.0.1:5174',
      { isMainFrame: true },
      devOpts
    ),
    false
  )

  // Cross-origin iframes / subframes inside a trusted window are denied.
  assert.equal(
    shouldAllowMediaPermissionRequest(
      trustedDevWc,
      'media',
      { isMainFrame: false, mediaTypes: ['audio'], requestingUrl: 'https://third-party.example/embed' },
      devOpts
    ),
    false
  )
  assert.equal(
    shouldAllowMediaPermissionCheck(
      trustedPkgWc,
      'videoCapture',
      'https://third-party.example',
      { isMainFrame: true },
      packagedOpts
    ),
    false
  )

  // Arbitrary local HTML preview outside resolveRendererIndex() is denied.
  assert.equal(
    shouldAllowMediaPermissionRequest(
      previewWc,
      'media',
      { isMainFrame: true, mediaTypes: ['audio'], requestingUrl: 'file:///C:/Users/me/preview.html' },
      packagedOpts
    ),
    false
  )

  // Non-media permissions stay denied even for trusted renderer.
  assert.equal(shouldAllowMediaPermissionRequest(trustedDevWc, 'geolocation', { isMainFrame: true }, devOpts), false)
})
