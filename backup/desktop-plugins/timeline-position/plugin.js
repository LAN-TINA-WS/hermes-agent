/**
 * Timeline Position — Left / Right / Hidden Layout for Conversation Timeline
 *
 * Clean, zero-statusbar-clutter plugin controlled via Ctrl+K / Cmd+K:
 *   - 对话时间轴：切换左侧 / 右侧停靠
 *   - 对话时间轴：停靠左侧
 *   - 对话时间轴：停靠右侧
 *   - 对话时间轴：显示 / 隐藏
 *
 * Persists your choice across restarts via plugin storage and hot-reloads
 * directly from `<HERMES_HOME>/desktop-plugins/timeline-position/plugin.js`.
 */

import { atom, haptic, host, icons, PALETTE_AREA } from '@hermes/plugin-sdk'

const PLUGIN_ID = 'timeline-position'
const STYLE_ID = 'hermes-plugin-timeline-position-css'
const STORAGE_KEY = 'side'
const ROOT_ATTR = 'data-hermes-timeline-side'

const VALID_SIDES = new Set(['left', 'right', 'hidden'])

const SIDE_LABELS = {
  left: '左侧',
  right: '右侧',
  hidden: '已隐藏'
}

const TIMELINE_CSS = `
/* ==========================================================================
   Timeline Position Plugin — Left / Right / Hidden layout rules
   ========================================================================== */

:root[${ROOT_ATTR}="left"] [data-slot="thread-timeline"] {
  right: auto !important;
  left: 0 !important;
  align-items: flex-start !important;
}

:root[${ROOT_ATTR}="left"] [data-slot="thread-timeline-ticks"] {
  align-items: flex-start !important;
}

:root[${ROOT_ATTR}="left"] [data-slot="thread-timeline-ticks"] > button {
  justify-content: flex-start !important;
  padding-right: 0 !important;
  padding-left: 0.25rem !important;
}

:root[${ROOT_ATTR}="left"] [data-slot="thread-timeline-popover"] {
  right: auto !important;
  left: 100% !important;
}

:root[${ROOT_ATTR}="left"] [data-slot="thread-timeline-popover"].translate-x-1 {
  --tw-translate-x: -0.25rem !important;
}

:root[${ROOT_ATTR}="hidden"] [data-slot="thread-timeline"] {
  display: none !important;
}
`

const $side = atom('right')
let activeStorage = null

function normalizeSide(value) {
  return typeof value === 'string' && VALID_SIDES.has(value) ? value : 'right'
}

function applyRootSide(side) {
  if (typeof document === 'undefined') {
    return
  }

  if (side === 'right') {
    document.documentElement.removeAttribute(ROOT_ATTR)
  } else {
    document.documentElement.setAttribute(ROOT_ATTR, side)
  }
}

function setSide(next) {
  const safe = normalizeSide(next)
  $side.set(safe)
  applyRootSide(safe)
  activeStorage?.set(STORAGE_KEY, safe)
  haptic('tap')
  host.notify({
    kind: 'info',
    message: `对话时间轴：${SIDE_LABELS[safe]}`
  })
}

function injectStyle() {
  if (typeof document === 'undefined') {
    return () => {}
  }

  let el = document.getElementById(STYLE_ID)

  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }

  el.textContent = TIMELINE_CSS

  return () => {
    const existing = document.getElementById(STYLE_ID)

    if (existing) {
      existing.remove()
    }

    document.documentElement.removeAttribute(ROOT_ATTR)
  }
}

export default {
  id: PLUGIN_ID,
  name: 'Timeline Position (时间轴左右切换)',
  register(ctx) {
    activeStorage = ctx.storage
    const initial = normalizeSide(ctx.storage.get(STORAGE_KEY, 'right'))
    $side.set(initial)

    const removeStyle = injectStyle()
    applyRootSide(initial)
    ctx.onDispose(() => {
      removeStyle()
      if (activeStorage === ctx.storage) {
        activeStorage = null
      }
    })

    ctx.register({
      id: 'toggle-side',
      area: PALETTE_AREA,
      data: {
        id: 'timeline-position-toggle',
        label: '对话时间轴：切换左侧 / 右侧停靠',
        icon: icons.PanelLeftIcon,
        keywords: ['timeline', 'left', 'right', 'side', '时间轴', '对话时间轴', '左侧', '右侧', '导航'],
        detail: () => SIDE_LABELS[$side.get()] ?? '右侧',
        detailVariant: 'state',
        keepOpen: true,
        run: () => setSide($side.get() === 'left' ? 'right' : 'left')
      }
    })

    ctx.register({
      id: 'dock-left',
      area: PALETTE_AREA,
      data: {
        id: 'timeline-position-left',
        label: '对话时间轴：停靠左侧',
        icon: icons.PanelLeftIcon,
        keywords: ['timeline', 'left', '时间轴', '对话时间轴', '左侧'],
        detail: () => ($side.get() === 'left' ? '当前' : ''),
        detailVariant: 'muted',
        run: () => setSide('left')
      }
    })

    ctx.register({
      id: 'dock-right',
      area: PALETTE_AREA,
      data: {
        id: 'timeline-position-right',
        label: '对话时间轴：停靠右侧',
        icon: icons.PanelLeftIcon,
        keywords: ['timeline', 'right', '时间轴', '对话时间轴', '右侧'],
        detail: () => ($side.get() === 'right' ? '当前' : ''),
        detailVariant: 'muted',
        run: () => setSide('right')
      }
    })

    ctx.register({
      id: 'hide-toggle',
      area: PALETTE_AREA,
      data: {
        id: 'timeline-position-hide',
        label: '对话时间轴：显示 / 隐藏',
        icon: icons.EyeOff,
        keywords: ['timeline', 'hide', 'show', '时间轴', '对话时间轴', '隐藏', '显示'],
        detail: () => ($side.get() === 'hidden' ? '已隐藏' : SIDE_LABELS[$side.get()] ?? '右侧'),
        detailVariant: 'state',
        keepOpen: true,
        run: () => setSide($side.get() === 'hidden' ? 'right' : 'hidden')
      }
    })
  }
}
