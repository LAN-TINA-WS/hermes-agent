import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { test } from 'vitest'

import {
  installDevToolsShortcutListener,
  installPreviewShortcutListener,
  installZoomShortcutListener
} from './input-shortcuts'

class FakeShortcutWebContents extends EventEmitter {
  zoomLevel = -0.5

  getZoomLevel(): number {
    return this.zoomLevel
  }
}

function emitBeforeInput(
  wc: FakeShortcutWebContents,
  input: { type: string; key: string; control?: boolean; meta?: boolean; alt?: boolean; shift?: boolean }
) {
  let prevented = false

  wc.emit('before-input-event', { preventDefault: () => (prevented = true) }, input)

  return prevented
}

test('installDevToolsShortcutListener triggers only on keyDown, never keyUp', () => {
  const wc = new FakeShortcutWebContents()
  let toggles = 0

  installDevToolsShortcutListener(wc, () => (toggles += 1), false)

  assert.equal(emitBeforeInput(wc, { key: 'F12', type: 'keyUp' }), false)
  assert.equal(toggles, 0)

  assert.equal(emitBeforeInput(wc, { key: 'F12', type: 'keyDown' }), true)
  assert.equal(toggles, 1)

  assert.equal(emitBeforeInput(wc, { control: true, key: 'I', shift: true, type: 'keyUp' }), false)
  assert.equal(toggles, 1)

  assert.equal(emitBeforeInput(wc, { control: true, key: 'I', shift: true, type: 'keyDown' }), true)
  assert.equal(toggles, 2)
})

test('installPreviewShortcutListener closes preview tab once on keyDown and ignores keyUp', () => {
  const wc = new FakeShortcutWebContents()
  let closes = 0

  installPreviewShortcutListener(wc, () => (closes += 1), true)

  assert.equal(emitBeforeInput(wc, { key: 'w', meta: true, type: 'keyUp' }), false)
  assert.equal(closes, 0)

  assert.equal(emitBeforeInput(wc, { key: 'w', meta: true, type: 'keyDown' }), true)
  assert.equal(closes, 1)
})

test('installZoomShortcutListener adjusts zoom once on keyDown and ignores keyUp', () => {
  const wc = new FakeShortcutWebContents()
  const applied: number[] = []

  installZoomShortcutListener(
    wc,
    {
      defaultZoomLevel: -0.578,
      onSetZoomLevel: next => {
        wc.zoomLevel = next
        applied.push(next)
      },
      zoomStep: 0.1
    },
    false
  )

  assert.equal(emitBeforeInput(wc, { control: true, key: '=', type: 'keyUp' }), false)
  assert.equal(emitBeforeInput(wc, { control: true, key: '-', type: 'keyUp' }), false)
  assert.equal(emitBeforeInput(wc, { control: true, key: '0', type: 'keyUp' }), false)
  assert.equal(applied.length, 0)

  assert.equal(emitBeforeInput(wc, { control: true, key: '=', type: 'keyDown' }), true)
  assert.equal(emitBeforeInput(wc, { control: true, key: '-', type: 'keyDown' }), true)
  assert.equal(emitBeforeInput(wc, { control: true, key: '0', type: 'keyDown' }), true)
  assert.equal(applied.length, 3)
  assert.equal(applied[2], -0.578)
})
