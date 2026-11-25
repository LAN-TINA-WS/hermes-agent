/**
 * Smooth Motion (丝滑衔接动效) — Independent Hot-Reload Motion Plugin for Hermes Desktop
 *
 * Theme-agnostic (works with Prism Catgirl, Gemini Prism, and every built-in theme!).
 * Zero repackaging, zero layout reflow, 120 FPS GPU-only (`transform` + `opacity`) motion:
 *   1. Directional Slide-In for Docked Sidebars, Right File Tree, Review, Preview & Minimized Rails
 *      (auto-detects left / right / bottom / center geometry; NEVER animates main chat pane on session switch!)
 *   2. Synchronized Terminal Pop-In (`[data-persistent-terminal]`, 100% compatible with WebGL + mix-blend-mode,
 *      zero extra `fit()` resize bursts!)
 *   3. Full-Screen Overlay Modal Pop-In (Settings, Command Center, Agents, Cron, Profiles, Star Map)
 *   4. Narrow Edge Drawer Slide-In, Toast Stack Enter, Ctrl+F FindBar Drop-In & Floating Pane Pop-In
 *   5. Thinking / Tool Disclosure Body Reveal (synced with DisclosureCaret 150ms rotation)
 *   6. Tactile Switch Spring & Subtle Micro-Interaction Polish
 *   7. Ctrl+K Command Palette speed toggle: 丝滑标准 (Standard) / 疾速轻动 (Snappy) / 关闭 (Off)
 */

import { haptic, host, icons, PALETTE_AREA } from '@hermes/plugin-sdk'

const PLUGIN_ID = 'smooth-motion'
const STYLE_ID = 'hermes-plugin-smooth-motion-css'
const MODE_STORAGE_KEY = 'smooth-motion-mode'
const ROOT_MODE_ATTR = 'data-hm-motion'
const ROOT_READY_ATTR = 'data-hm-ready'

const MODES = ['standard', 'snappy', 'off']
const MODE_LABELS = {
  standard: '丝滑标准 (Standard · 200ms)',
  snappy: '疾速轻动 (Snappy · 135ms)',
  off: '已关闭 (Off)'
}

const MODE_ON = `${ROOT_MODE_ATTR}]:not([${ROOT_MODE_ATTR}="off"`

const SMOOTH_MOTION_CSS = `
/* ==========================================================================
   Smooth Motion Plugin — GPU-Only 120 FPS Transition Choreography
   - Strictly zero layout-thrashing width/flex transitions (sash drag stays 0ms!)
   - Strictly zero session-switch delay on main chat pane
   - Strictly zero :has(), zero backdrop-filter, full prefers-reduced-motion support
   ========================================================================== */

:root[${ROOT_MODE_ATTR}="standard"] {
  --hm-ease-out: cubic-bezier(0.16, 1, 0.3, 1);
  --hm-ease-spring: cubic-bezier(0.22, 1.14, 0.36, 1);
  --hm-dur-micro: 140ms;
  --hm-dur-float: 175ms;
  --hm-dur-panel: 210ms;
  --hm-dur-overlay: 200ms;
  --hm-dur-backdrop: 150ms;
}

:root[${ROOT_MODE_ATTR}="snappy"] {
  --hm-ease-out: cubic-bezier(0.16, 1, 0.3, 1);
  --hm-ease-spring: cubic-bezier(0.22, 1.12, 0.36, 1);
  --hm-dur-micro: 100ms;
  --hm-dur-float: 120ms;
  --hm-dur-panel: 145ms;
  --hm-dur-overlay: 140ms;
  --hm-dur-backdrop: 110ms;
}

/* ── Keyframes (All GPU transform + opacity, ending at clean transform: none) ── */

@keyframes hm-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes hm-slide-from-right {
  from {
    opacity: 0;
    transform: translate3d(20px, 0, 0) scale(0.992);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-slide-from-left {
  from {
    opacity: 0;
    transform: translate3d(-20px, 0, 0) scale(0.992);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-slide-from-bottom {
  from {
    opacity: 0;
    transform: translate3d(0, 16px, 0) scale(0.994);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-center-reveal {
  from {
    opacity: 0;
    transform: scale(0.985);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-overlay-pop {
  from {
    opacity: 0;
    transform: translate3d(0, 10px, 0) scale(0.976);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-drawer-left {
  from {
    opacity: 0;
    transform: translate3d(-28px, 0, 0);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-drawer-right {
  from {
    opacity: 0;
    transform: translate3d(28px, 0, 0);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-drop-down {
  from {
    opacity: 0;
    transform: translate3d(0, -10px, 0) scale(0.978);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-toast-right {
  from {
    opacity: 0;
    transform: translate3d(20px, 0, 0) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes hm-disclosure-open {
  from {
    opacity: 0;
    transform: translate3d(0, -5px, 0);
  }
  to {
    transform: none;
  }
}

@keyframes hm-page-reveal {
  from {
    opacity: 0;
    transform: translate3d(0, 5px, 0);
  }
  to {
    transform: none;
  }
}

/* ── 1. Docked Sidebars, Right File Tree, Review, Preview & Terminal Pop-In ── */
/* Automatically defers when native Plan-B [data-native-motion="split"] is present! */
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-tree-group][data-hm-enter="right"],
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-persistent-terminal][data-hm-enter="right"] {
  animation: hm-slide-from-right var(--hm-dur-panel) var(--hm-ease-out) both;
}

:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-tree-group][data-hm-enter="left"],
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-persistent-terminal][data-hm-enter="left"] {
  animation: hm-slide-from-left var(--hm-dur-panel) var(--hm-ease-out) both;
}

:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-tree-group][data-hm-enter="bottom"],
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-persistent-terminal][data-hm-enter="bottom"] {
  animation: hm-slide-from-bottom var(--hm-dur-panel) var(--hm-ease-out) both;
}

:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-tree-group][data-hm-enter="center"] {
  animation: hm-center-reveal var(--hm-dur-panel) var(--hm-ease-out) both;
}

/* ── 2. Full-Screen Overlays (Fallback only when native overlay motion absent) ── */
:root[${MODE_ON}] [data-overlay-surface]:not([data-native-motion]) {
  animation: hm-fade-in var(--hm-dur-backdrop) ease-out backwards;
}

:root[${MODE_ON}] [data-overlay-surface]:not([data-native-motion]) > div {
  animation: hm-overlay-pop var(--hm-dur-overlay) var(--hm-ease-out) backwards;
  transform-origin: 50% 44%;
}

/* ── 3. Narrow Viewport Edge Drawers (Fallback only when native drawer absent) ── */
:root[${MODE_ON}] div.absolute.inset-y-0.z-40.left-0.shadow-2xl:not([data-native-motion]) {
  animation: hm-drawer-left var(--hm-dur-panel) var(--hm-ease-out) backwards;
}

:root[${MODE_ON}] div.absolute.inset-y-0.z-40.right-0.shadow-2xl:not([data-native-motion]) {
  animation: hm-drawer-right var(--hm-dur-panel) var(--hm-ease-out) backwards;
}

/* ── 4. Toast Notification Stacks, Ctrl+F FindBar & Floating Panes ── */
:root[${MODE_ON}] body > div[role="region"].fixed.left-1\\/2:not([data-native-motion]) > [role="status"],
:root[${MODE_ON}] body > div[role="region"].fixed.left-1\\/2:not([data-native-motion]) > [role="alert"],
:root[${MODE_ON}] body > div[role="region"].fixed.left-1\\/2:not([data-native-motion]) > div {
  animation: hm-drop-down var(--hm-dur-float) var(--hm-ease-out) backwards;
}

:root[${MODE_ON}] body > div[role="region"].fixed.right-4.bottom-4:not([data-native-motion]) > [role="status"],
:root[${MODE_ON}] body > div[role="region"].fixed.right-4.bottom-4:not([data-native-motion]) > [role="alert"] {
  animation: hm-toast-right var(--hm-dur-float) var(--hm-ease-out) backwards;
}

:root[${MODE_ON}] div[role="search"].fixed.right-4:not([data-native-motion]) {
  animation: hm-drop-down var(--hm-dur-float) var(--hm-ease-out) backwards;
  transform-origin: top right;
}

:root[${MODE_ON}] [data-floating-pane]:not([data-native-motion]) {
  animation: hm-overlay-pop var(--hm-dur-float) var(--hm-ease-out) backwards;
}

/* ── 5. Thinking & Tool Disclosure Body Reveal (Fallback only when native collapse absent) ── */
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-slot="aui_thinking-disclosure"] > div.mt-0\\.5:not([data-native-motion]),
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-slot="tool-block"][data-tool-open] > div.relative.grid:not([data-native-motion]) {
  animation: hm-disclosure-open var(--hm-dur-float) var(--hm-ease-out) backwards;
}

/* ── 6. Secondary Full-Page Views (Skills / Messaging / Artifacts) Soft Reveal ── */
:root[${MODE_ON}][${ROOT_READY_ATTR}="1"] [data-tree-group] section.h-full.bg-\\(--ui-chat-surface-background\\) {
  animation: hm-page-reveal var(--hm-dur-micro) var(--hm-ease-out) backwards;
}

/* ── 7. Tactile Micro-Interactions (Switch Spring, Caret Curve & Crisp Button Press) ── */
:root[${MODE_ON}] [data-slot="switch-thumb"] {
  transition-duration: 185ms !important;
  transition-timing-function: var(--hm-ease-spring) !important;
}

:root[${MODE_ON}] [data-slot="button"]:not(:disabled),
:root[${MODE_ON}] button[data-variant]:not([data-sidebar="menu-button"]):not(:disabled) {
  transition:
    transform var(--hm-dur-micro) var(--hm-ease-out),
    background-color var(--hm-dur-micro) ease,
    border-color var(--hm-dur-micro) ease,
    color var(--hm-dur-micro) ease,
    box-shadow var(--hm-dur-micro) ease,
    opacity var(--hm-dur-micro) ease;
}

:root[${MODE_ON}] [data-slot="button"]:not(:disabled):active,
:root[${MODE_ON}] button[data-variant="default"]:not([data-sidebar="menu-button"]):not(:disabled):active {
  transform: scale(0.972);
}

:root[${MODE_ON}] [data-overlay-surface] aside button,
:root[${MODE_ON}] .row-hover:not(:hover),
:root[${MODE_ON}] [data-sidebar="menu-button"],
:root[${MODE_ON}] [data-slot="command-item"],
:root[${MODE_ON}] [data-slot="select-item"],
:root[${MODE_ON}] [data-slot="dropdown-menu-item"],
:root[${MODE_ON}] [data-slot="context-menu-item"] {
  transition-duration: var(--hm-dur-micro) !important;
  transition-timing-function: var(--hm-ease-out) !important;
}

@media (prefers-reduced-motion: reduce) {
  :root[${ROOT_MODE_ATTR}] *,
  :root[${ROOT_MODE_ATTR}] *::before,
  :root[${ROOT_MODE_ATTR}] *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
`

function normalizeMode(value) {
  return MODES.includes(value) ? value : 'standard'
}

function applyRootMode(mode) {
  if (typeof document === 'undefined') {
    return
  }

  const root = document.documentElement
  // Keep explicit `data-hm-motion="off"` so native Plan-B code (getMotionScale / CSS vars)
  // can distinguish explicit user "off" from default "standard" when the plugin is installed!
  root.setAttribute(ROOT_MODE_ATTR, mode)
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
  el.textContent = SMOOTH_MOTION_CSS

  return () => {
    const existing = document.getElementById(STYLE_ID)
    if (existing) {
      existing.remove()
    }
  }
}

/** Resolve the cleanest directional slide-in axis for a newly revealed pane or terminal.
 *  Uses a 52px edge tolerance so a right-docked PersistentTerminal (inset by 36px TerminalRail)
 *  matches its enclosing TreeGroup's exact slide direction pixel-for-pixel. */
function detectSlideDirection(rect) {
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 800
  const nearLeft = rect.left <= 52
  const nearRight = vw - rect.right <= 52
  const nearBottom = vh - rect.bottom <= 64

  if (nearRight && !nearLeft && rect.width < vw * 0.62) {
    return 'right'
  }
  if (nearLeft && !nearRight && rect.width < vw * 0.62) {
    return 'left'
  }
  if (nearBottom && rect.width >= vw * 0.48) {
    return 'bottom'
  }
  if (nearRight) {
    return 'right'
  }
  if (nearLeft) {
    return 'left'
  }
  return 'center'
}

function isMainWorkspaceGroup(el) {
  return Boolean(
    el.querySelector('[data-session-anchor="workspace"]') || el.querySelector('[data-chat-surface]')
  )
}

export default {
  id: PLUGIN_ID,
  name: '丝滑衔接动效 (Smooth Motion)',
  register(ctx) {
    const removeStyle = injectStyle()
    ctx.onDispose(removeStyle)

    let currentMode = normalizeMode(ctx.storage.get(MODE_STORAGE_KEY, 'standard'))
    applyRootMode(currentMode)

    const clearTimers = new WeakMap()

    const triggerEnter = (el, dir) => {
      if (!el || currentMode === 'off') {
        return
      }
      if (typeof document !== 'undefined' && document.documentElement.getAttribute(ROOT_READY_ATTR) !== '1') {
        return
      }

      const prevTimer = clearTimers.get(el)
      if (prevTimer) {
        window.clearTimeout(prevTimer)
      }

      // Clean restart so rapid close -> reopen always replays smoothly.
      if (el.hasAttribute('data-hm-enter')) {
        el.removeAttribute('data-hm-enter')
        void el.offsetWidth
      }

      el.setAttribute('data-hm-enter', dir)

      const cleanup = () => {
        el.removeAttribute('data-hm-enter')
        el.removeEventListener('animationend', onAnimEnd)
        const t = clearTimers.get(el)
        if (t) {
          window.clearTimeout(t)
          clearTimers.delete(el)
        }
      }

      const onAnimEnd = event => {
        if (event.target === el) {
          cleanup()
        }
      }

      el.addEventListener('animationend', onAnimEnd)
      const fallbackMs = currentMode === 'snappy' ? 220 : 300
      clearTimers.set(el, window.setTimeout(cleanup, fallbackMs))
    }

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      // Track previous visibility & expanded state per [data-tree-group]
      // States: 'hidden' (display:none or 0px), 'rail' (minimized <= 38px), 'open' (full pane)
      const groupStates = new WeakMap()
      let lastTerminalVisible = null
      let rafId = 0
      let readyTimer = 0
      let termEnterRaf = 0
      let observer = null
      let disposed = false

      const hasNativeSplitMotion = () => Boolean(document.querySelector('[data-native-motion="split"]'))

      const disconnectObserver = () => {
        if (observer) {
          observer.disconnect()
          observer = null
        }
      }

      const scanPanes = (initial = false) => {
        // When Plan-B native split choreography is active, disconnect any fallback
        // observer immediately so Blink never allocates MutationRecords on #root!
        if (disposed || hasNativeSplitMotion()) {
          disconnectObserver()
          return
        }

        const groups = document.querySelectorAll('[data-tree-group]')
        for (let i = 0; i < groups.length; i += 1) {
          const el = groups[i]
          const r = el.getBoundingClientRect()
          const hidden = r.width < 4 || r.height < 4
          const rail = !hidden && (r.width <= 38 || r.height <= 38)
          const nextState = hidden ? 'hidden' : rail ? 'rail' : 'open'
          const prevState = groupStates.get(el)
          groupStates.set(el, nextState)

          if (initial || nextState !== 'open') {
            continue
          }

          // Trigger directional pop-in ONLY when transitioning from hidden/rail/new -> open,
          // and NEVER on the main workspace chat pane (keeps session switching 0ms instant!).
          if ((prevState === 'hidden' || prevState === 'rail' || prevState === undefined) && !isMainWorkspaceGroup(el)) {
            triggerEnter(el, detectSlideDirection(r))
          }
        }

        const termHost = document.querySelector('[data-persistent-terminal]')
        if (termHost) {
          const isVisible = termHost.getAttribute('aria-hidden') !== 'true'
          if (initial) {
            lastTerminalVisible = isVisible
          } else if (isVisible && lastTerminalVisible === false) {
            lastTerminalVisible = true
            // PersistentTerminal only sets aria-hidden="false" once its rect is live,
            // so reading getBoundingClientRect() in the same frame syncs 1:1 with the TreeGroup!
            const r = termHost.getBoundingClientRect()
            if (r.width >= 40 && r.height >= 40) {
              triggerEnter(termHost, detectSlideDirection(r))
            } else {
              if (termEnterRaf) {
                window.cancelAnimationFrame(termEnterRaf)
              }
              termEnterRaf = window.requestAnimationFrame(() => {
                termEnterRaf = 0
                if (disposed) {
                  return
                }
                const nextR = termHost.getBoundingClientRect()
                if (nextR.width >= 40 && nextR.height >= 40) {
                  triggerEnter(termHost, detectSlideDirection(nextR))
                }
              })
            }
          } else {
            lastTerminalVisible = isVisible
          }
        }
      }

      const scheduleScan = () => {
        if (disposed || rafId) {
          return
        }
        rafId = window.requestAnimationFrame(() => {
          rafId = 0
          scanPanes(false)
        })
      }

      const attachFallbackObserver = () => {
        if (disposed || observer || hasNativeSplitMotion()) {
          return
        }
        const rootEl = document.getElementById('root') || document.body
        if (!rootEl) {
          return
        }
        observer = new MutationObserver(records => {
          if (disposed || hasNativeSplitMotion()) {
            disconnectObserver()
            return
          }
          for (let i = 0; i < records.length; i += 1) {
            const rec = records[i]
            const target = rec.target
            if (!(target instanceof HTMLElement)) {
              continue
            }
            if (rec.type === 'attributes') {
              if (
                rec.attributeName === 'aria-hidden' &&
                target.hasAttribute('data-persistent-terminal')
              ) {
                scheduleScan()
                return
              }
              if (
                rec.attributeName === 'style' &&
                target.parentElement &&
                target.parentElement.hasAttribute('data-tree-split')
              ) {
                scheduleScan()
                return
              }
            } else if (rec.type === 'childList') {
              if (
                target.hasAttribute('data-tree-split') ||
                (target.parentElement && target.parentElement.hasAttribute('data-tree-split'))
              ) {
                scheduleScan()
                return
              }
            }
          }
        })
        observer.observe(rootEl, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['style', 'aria-hidden']
        })
      }

      // Seed existing visible panes silently so cold boot / hot-reload never shakes the screen.
      // Only attach the fallback #root MutationObserver after ready if native split motion is absent.
      scanPanes(true)
      readyTimer = window.setTimeout(() => {
        readyTimer = 0
        if (disposed) {
          return
        }
        document.documentElement.setAttribute(ROOT_READY_ATTR, '1')
        if (hasNativeSplitMotion()) {
          disconnectObserver()
          return
        }
        scanPanes(true)
        attachFallbackObserver()
      }, 280)

      ctx.onDispose(() => {
        disposed = true
        disconnectObserver()
        if (readyTimer) window.clearTimeout(readyTimer)
        if (rafId) window.cancelAnimationFrame(rafId)
        if (termEnterRaf) window.cancelAnimationFrame(termEnterRaf)
        document.documentElement.removeAttribute(ROOT_MODE_ATTR)
        document.documentElement.removeAttribute(ROOT_READY_ATTR)
        document.querySelectorAll('[data-hm-enter]').forEach(el => {
          el.removeAttribute('data-hm-enter')
        })
      })
    } else {
      ctx.onDispose(() => {
        if (typeof document !== 'undefined') {
          document.documentElement.removeAttribute(ROOT_MODE_ATTR)
          document.documentElement.removeAttribute(ROOT_READY_ATTR)
        }
      })
    }

    const paletteIcon = icons.Sparkles || icons.Wand2 || icons.Palette

    ctx.register({
      id: 'cycle-motion-mode',
      area: PALETTE_AREA,
      data: {
        id: 'smooth-motion-cycle-mode',
        label: '丝滑衔接动效: 切换动画档位（标准 / 疾速 / 关闭）',
        icon: paletteIcon,
        keywords: [
          'motion',
          'animation',
          'smooth',
          'transition',
          'slide',
          '动效',
          '动画',
          '衔接',
          '丝滑',
          '弹出',
          '侧栏'
        ],
        detail: () => MODE_LABELS[currentMode] || MODE_LABELS.standard,
        detailVariant: 'state',
        keepOpen: true,
        run: () => {
          const idx = MODES.indexOf(currentMode)
          currentMode = MODES[(idx + 1) % MODES.length]
          ctx.storage.set(MODE_STORAGE_KEY, currentMode)
          applyRootMode(currentMode)
          if (typeof haptic === 'function') {
            haptic('tap')
          }
          host.notify({
            kind: 'info',
            message: `丝滑衔接动效已切换为：${MODE_LABELS[currentMode]}`
          })
        }
      }
    })
  }
}
