import { group, mirrorTreeHorizontal, split } from '@/components/pane-shell/tree/model'
import { registerBundledPresets } from '@/components/pane-shell/tree/presets'
import { getRuntimeI18nLocale, subscribeRuntimeI18nLocale } from '@/i18n/runtime'

// ---------------------------------------------------------------------------
// Layout presets — CHAT (main) always dominates.
// ---------------------------------------------------------------------------

// The REAL default: sessions left, chat main, and the right sidebars in column
// order main | … | review | file-browser (files outermost). Each is its OWN
// zone. Review collapses to nothing while its pane is hidden (⌘G off).
//
// Preview tiles are DYNAMIC panes (like session tiles), so no preset names one:
// they're registered by watchPreviewTiles as tabs open, and dockPaneBeside lands
// each one directly beside the file tree wherever that currently lives — so a
// file double-click still slides a preview open as its own pane next to the
// tree, never as a tab stacked into the files sidebar.
export const DEFAULT_TREE = split(
  'row',
  [
    group(['sessions'], { id: 'grp-sessions' }),
    group(['workspace'], { id: 'grp-main' }),
    split(
      'column',
      [
        split(
          'row',
          [group(['review'], { id: 'grp-review' }), group(['files'], { id: 'grp-files' })],
          [1, 1.2],
          'spl-rail'
        ),
        group(['terminal'], { id: 'grp-terminal' })
      ],
      [1.6, 1],
      'spl-right'
    )
  ],
  [1, 3.4, 1.25],
  'spl-root'
)

// Focus is one column of attention: files and review are tabs BEHIND the chat,
// the terminal a collapsed rail under it — opening the terminal must never
// cover the conversation, which a terminal tab did.
export const FOCUS_TREE = split(
  'row',
  [group(['sessions']), split('column', [group(['workspace', 'files', 'review']), group(['terminal'])], [3, 1])],
  [1, 4.6]
)

// Basic is sessions and chat with the tooling RESTING in its own slots: the
// terminal a collapsed rail under the chat (its column carries the chat, so
// ⌘J folding the right side can never take the rail with it), review and
// files a right column that ⌘J / ⌘G open. A tree that simply omitted them was
// a lie — applying it adopts every missing pane back in as workspace tabs,
// which is Focus.
export const BASIC_TREE = split(
  'row',
  [
    group(['sessions']),
    split('column', [group(['workspace']), group(['terminal'])], [3, 1]),
    split('row', [group(['review']), group(['files'])], [1, 1.2])
  ],
  [1, 3.4, 1.25]
)

const BASIC_RESTING = ['terminal', 'files', 'review'] as const

export const TERMINAL_TREE = split(
  'column',
  [
    split('row', [group(['sessions']), group(['workspace']), group(['files', 'review'])], [1, 3.2, 1.2]),
    group(['terminal'])
  ],
  [3, 1]
)

// Terminal deck opens the bottom terminal immediately while files/review rest in
// the closed right column; review rests with files so closing the file tree
// does not leave ⌘G reading open while nothing shows.
const TERMINAL_RESTING = ['files', 'review'] as const

// The first-run intro's borrowed layout: the chat alone, no tab strip. Unlisted,
// and applied while layout persistence is held (onboarding/first-run/assembly.ts).
export const DEMO_LAYOUT_ID = 'demo'

export const DEMO_TREE = group(['workspace'], { tabStrip: 'never' })

export const QUAD_TREE = split(
  'column',
  [
    split('row', [group(['sessions', 'files']), group(['workspace'])], [1, 3]),
    split('row', [group(['terminal']), group(['review'])], [1.4, 1])
  ],
  [3, 1]
)

function presetTitles() {
  const locale = getRuntimeI18nLocale()

  if (locale === 'zh') {
    return {
      basic: '基础',
      default: '默认',
      demo: '演示',
      focus: '专注',
      quad: '四宫格',
      sidebarLeft: '左侧栏',
      sidebarRight: '右侧栏',
      terminalDeck: '终端工作台'
    }
  }

  if (locale === 'zh-hant') {
    return {
      basic: '基礎',
      default: '預設',
      demo: '示範',
      focus: '專注',
      quad: '四宮格',
      sidebarLeft: '左側欄',
      sidebarRight: '右側欄',
      terminalDeck: '終端工作台'
    }
  }

  return {
    basic: 'Basic',
    default: 'Default',
    demo: 'Demo',
    focus: 'Focus',
    quad: 'Quad',
    sidebarLeft: 'Sidebar left',
    sidebarRight: 'Sidebar right',
    terminalDeck: 'Terminal deck'
  }
}

export function registerLayoutPresets() {
  // Simple is always the Basic arrangement; its one choice is which side the
  // sidebar sits. The decks are Advanced — arranging tooling is the point.
  const register = () => {
    const titles = presetTitles()

    return registerBundledPresets([
      {
        id: 'sidebar-left',
        title: titles.sidebarLeft,
        order: 0,
        tree: BASIC_TREE,
        resting: BASIC_RESTING,
        tier: 'simple'
      },
      {
        id: 'sidebar-right',
        title: titles.sidebarRight,
        order: 1,
        tree: mirrorTreeHorizontal(BASIC_TREE),
        resting: BASIC_RESTING,
        tier: 'simple'
      },
      { id: 'default', title: titles.default, order: 0, tree: DEFAULT_TREE, tier: 'advanced' },
      { id: 'basic', title: titles.basic, order: 5, tree: BASIC_TREE, resting: BASIC_RESTING, tier: 'advanced' },
      { id: 'focus', title: titles.focus, order: 10, tree: FOCUS_TREE, resting: ['terminal'], tier: 'advanced' },
      {
        id: 'terminal-deck',
        title: titles.terminalDeck,
        order: 20,
        tree: TERMINAL_TREE,
        resting: TERMINAL_RESTING,
        tier: 'advanced'
      },
      { id: 'quad', title: titles.quad, order: 30, tree: QUAD_TREE, tier: 'advanced' },
      { id: DEMO_LAYOUT_ID, listed: false, title: titles.demo, order: 40, tree: DEMO_TREE }
    ])
  }

  let dispose = register()
  const stopLocale = subscribeRuntimeI18nLocale(() => {
    dispose()
    dispose = register()
  })

  return () => {
    stopLocale()
    dispose()
  }
}
