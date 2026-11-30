import { atom } from 'nanostores'
import { afterEach, describe, expect, it } from 'vitest'

import { $stripToolsRevision } from '@/components/pane-shell/tree/store'
import { registry } from '@/contrib/registry'
import { setRuntimeI18nLocale, translateNow, TRANSLATIONS } from '@/i18n'

import { paneMirror } from './pane-mirror'

describe('paneMirror locale refresh', () => {
  afterEach(() => {
    setRuntimeI18nLocale('en')
    document.documentElement.lang = 'en'
  })

  it('re-syncs mirrored pane titles and invalidates strip tools when document lang updates after locale hydration', async () => {
    setRuntimeI18nLocale('en')
    document.documentElement.lang = 'en'

    const $items = atom([{ id: 'tab-1' }])
    const watch = paneMirror({
      close: () => {},
      key: item => item.id,
      minWidth: '20rem',
      prefix: 'locale-test-tile',
      render: () => null,
      source: $items,
      stripTools: () => [],
      title: () => translateNow('chatExtras.preview')
    })

    watch()

    const paneId = 'locale-test-tile:tab-1'
    const before = registry.getArea('panes').find(entry => entry.id === paneId)
    expect(before?.title).toBe(TRANSLATIONS.en.chatExtras.preview)

    const toolsRevisionBefore = $stripToolsRevision.get()

    // Matches I18nProvider's useEffect order: setRuntimeI18nLocale then documentElement.lang.
    setRuntimeI18nLocale('zh')
    document.documentElement.lang = 'zh'

    // MutationObserver callbacks run as a microtask.
    await Promise.resolve()

    const after = registry.getArea('panes').find(entry => entry.id === paneId)
    expect(after?.title).toBe(TRANSLATIONS.zh.chatExtras.preview)
    expect($stripToolsRevision.get()).toBeGreaterThan(toolsRevisionBefore)

    // Clean up registered test tile.
    $items.set([])
  })
})
