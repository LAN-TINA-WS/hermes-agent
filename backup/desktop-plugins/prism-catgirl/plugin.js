/**
 * 虹彩星猫 (Prism Catgirl) — Antigravity-Grade Full-Frame Iridescent Theme for Hermes Desktop
 *
 * Built independently from `gemini-prism` (leaving `gemini-prism` 100% untouched!).
 * Features:
 *   1. Antigravity V16's exact full-frame Prism Catgirl architecture:
 *      - 100% transparent outer frame (Topbar + Sidebar + Statusbar) + floating rounded
 *        sheer-crystal center chat sheet (`[data-chat-surface]`, 12px radius + hairline border).
 *   2. Dedicated Right-Sidebar Mode (`data-pc-side="right"`) + Auto-Follow + Manual Flip:
 *      - When the sidebar is on the right, Sky Blue (#6E9FEE) anchors the top-right (`新建会话`),
 *        while the bottom-right (`视频 / 图片 / 日常类型`) stays crisp Aqua-Mint -> Pastel Lavender
 *        (ZERO reddish bottom-right corner!), and soft Star Gold + Orchid-Sakura bloom gently
 *        underneath the bottom-left frosted chat card.
 *      - Automatically detects Hermes's `panesFlipped` sidebar side on load, resize, and toggle,
 *        plus a Ctrl+K command (`自动跟随 / 右侧栏模式 / 左侧栏模式`) to override/flip anytime.
 *   3. `gemini-prism`'s beloved iridescent rainbow-bordered user bubbles, living prismatic
 *      composer border, gradient Markdown headings, and rainbow statusbar hairline — with ZERO
 *      leaking outer boxes (`[data-slot="aui_user-message-root"]` stays 100% transparent).
 *   4. GPU-isolated fixed compositor layer (`:root::before` + `translateZ(0)` + `contain: strict`),
 *      zero `background-attachment: fixed`, zero `backdrop-filter: blur()`.
 */

import { host, icons, PALETTE_AREA, THEMES_AREA } from '@hermes/plugin-sdk'

const THEME_ID = 'prism-catgirl'
const STYLE_ID = 'hermes-theme-prism-catgirl-css'
const USER_THEMES_STORAGE_KEY = 'hermes-desktop-user-themes-v1'
const SHIMMER_STORAGE_KEY = 'prism-catgirl-shimmer'
const INTENSITY_STORAGE_KEY = 'prism-catgirl-intensity'
const MENU_INTENSITY_STORAGE_KEY = 'prism-catgirl-menu-intensity'
const SIDE_MODE_STORAGE_KEY = 'prism-catgirl-side-mode'

const INTENSITIES = ['subtle', 'standard', 'vivid']
const INTENSITY_LABELS = {
  subtle: '柔雾轻彩 (Subtle)',
  standard: '晴空炫彩 (Standard)',
  vivid: '浓郁虹彩 (Vivid)'
}

const MENU_INTENSITIES = ['follow', 'subtle', 'standard', 'vivid']
const MENU_INTENSITY_LABELS = {
  follow: '跟随背景浓度 (Follow)',
  subtle: '清透微彩 (Subtle)',
  standard: '柔彩标准 (Standard)',
  vivid: '浓郁炫彩 (Vivid)'
}

const SIDE_MODES = ['auto', 'right', 'left']
const SIDE_MODE_LABELS = {
  auto: '自动跟随侧栏 (Auto)',
  right: '右侧栏模式 (Right)',
  left: '左侧栏模式 (Left)'
}

const SYSTEM_SANS =
  '"Segoe WPC", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", emoji'
const SYSTEM_MONO =
  '"JetBrains Mono", Menlo, Monaco, "SF Mono", "Courier Prime", monospace, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", emoji'

/** @type {import('@hermes/plugin-sdk').Contribution['data']} */
const PRISM_CATGIRL_THEME = {
  name: THEME_ID,
  label: '虹彩星猫 (Prism Catgirl)',
  description: 'AGY 同款全框炫彩渐变 × 白缎悬浮水晶聊天板（支持左/右侧栏自动适配）',
  colors: {
    // 晴空白缎 (Light): matches Antigravity V16 Prism Catgirl Light
    background: '#EDF4FF',
    foreground: '#2B2858',
    card: '#FFFFFF',
    cardForeground: '#2B2858',
    muted: '#EFF5FF',
    mutedForeground: '#5C6494',
    popover: '#F8FBFF',
    popoverForeground: '#2B2858',
    primary: '#5288E8',
    primaryForeground: '#FFFFFF',
    secondary: '#EDF4FF',
    secondaryForeground: '#2B2858',
    accent: '#F5EEFF',
    accentForeground: '#2B2858',
    border: '#CFE0FA',
    input: '#C3D6F7',
    ring: '#5C92E8',
    midground: '#5288E8',
    midgroundForeground: '#FFFFFF',
    composerRing: '#9E74DA',
    destructive: '#D84B78',
    destructiveForeground: '#FFFFFF',
    sidebarBackground: '#EAF3FF',
    sidebarBorder: '#D4E1F9',
    userBubble: '#FFFFFF',
    userBubbleBorder: '#BDD4F8'
  },
  darkColors: {
    // 星猫绀夜 (Dark): matches Antigravity V16 Prism Catgirl Dark
    background: '#131838',
    foreground: '#EEF5FF',
    card: '#192048',
    cardForeground: '#EEF5FF',
    muted: '#202856',
    mutedForeground: '#9AAAD6',
    popover: '#1B224C',
    popoverForeground: '#EEF5FF',
    primary: '#6E9FEE',
    primaryForeground: '#0F1533',
    secondary: '#242D60',
    secondaryForeground: '#E2ECFF',
    accent: '#2E275B',
    accentForeground: '#F6F0FF',
    border: '#323E78',
    input: '#2B366B',
    ring: '#93D4EB',
    midground: '#81B3F5',
    midgroundForeground: '#0F1533',
    composerRing: '#B492E0',
    destructive: '#F47B9C',
    destructiveForeground: '#1D0914',
    sidebarBackground: '#101634',
    sidebarBorder: '#2A3569',
    userBubble: '#1A2250',
    userBubbleBorder: '#4C64A8'
  },
  typography: {
    fontSans: SYSTEM_SANS,
    fontMono: SYSTEM_MONO
  },
  terminal: {
    // Pure white canvas + CSS multiply on [data-persistent-terminal] = 100% lossless
    // full-aurora see-through while preserving WebGL crisp subpixel text & 4.5:1 contrast!
    background: '#FFFFFF',
    cursorAccent: '#FFFFFF',
    foreground: '#2B2858',
    cursor: '#5288E8',
    selectionBackground: 'rgba(110, 159, 238, 0.26)',
    black: '#2B2858',
    red: '#D84B78',
    green: '#2EA37E',
    yellow: '#C48A18',
    blue: '#467EE0',
    magenta: '#C8629E',
    cyan: '#3298BE',
    white: '#DDE6F7',
    brightBlack: '#6D73A1',
    brightRed: '#E76B94',
    brightGreen: '#4BBF9A',
    brightYellow: '#DBA432',
    brightBlue: '#6E9FEE',
    brightMagenta: '#D882B8',
    brightCyan: '#58B8D8',
    brightWhite: '#FFFFFF'
  },
  darkTerminal: {
    // Pure black canvas + CSS screen on [data-persistent-terminal] = 100% lossless
    // dark-aurora see-through with luminous starlight ANSI glyphs!
    background: '#000000',
    cursorAccent: '#000000',
    foreground: '#EEF5FF',
    cursor: '#93D4EB',
    selectionBackground: 'rgba(129, 179, 245, 0.34)',
    black: '#1B2148',
    red: '#F47B9C',
    green: '#8CE0C4',
    yellow: '#F5E8B1',
    blue: '#6E9FEE',
    magenta: '#F4ACCF',
    cyan: '#93D4EB',
    white: '#DDE8FC',
    brightBlack: '#7686B8',
    brightRed: '#FA9CB6',
    brightGreen: '#B6E3D3',
    brightYellow: '#FAF0C8',
    brightBlue: '#81B3F5',
    brightMagenta: '#C8AEEC',
    brightCyan: '#B2E4F5',
    brightWhite: '#FFFFFF'
  }
}

const PRISM_CATGIRL_CSS = `
/* ==========================================================================
   虹彩星猫 (Prism Catgirl) — Antigravity V16 Twin Architecture for Hermes Desktop
   - Full-frame 100% transparent Topbar / Sidebar / Statusbar -> Rich glowing aurora frame!
   - Floating rounded sheer-crystal Chat Sheet inside the aurora frame!
   - Dedicated Left-Sidebar & Right-Sidebar aurora palettes (ZERO reddish bottom-right!)
   Strictly scoped to :root[data-hermes-theme="prism-catgirl"]
   ========================================================================== */

@keyframes pc-prism-flow {
  0% { background-position: 0% 50%; }
  50% { background-position: 100% 50%; }
  100% { background-position: 0% 50%; }
}

/* ── DEFAULT / LEFT-SIDEBAR MODE (Light) ─────────────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] {
  --pc-prism-grad: linear-gradient(
    112deg,
    #5288E8 0%,
    #58B8D8 24%,
    #6AC8A8 46%,
    #E8C054 68%,
    #DF7AA8 86%,
    #9E74DA 100%
  );
  --pc-prism-loop: linear-gradient(
    115deg,
    #5288E8 0%,
    #58B8D8 18%,
    #6AC8A8 34%,
    #E8C054 50%,
    #DF7AA8 66%,
    #9E74DA 82%,
    #5288E8 100%
  );
  --pc-vertical-prism: linear-gradient(
    180deg,
    #5288E8 0%,
    #58B8D8 24%,
    #6AC8A8 46%,
    #E8C054 68%,
    #DF7AA8 86%,
    #9E74DA 100%
  );
  --pc-heading-grad: linear-gradient(
    102deg,
    #3C72D8 0%,
    #3E9FC4 36%,
    #9B6DD4 72%,
    #D86A9C 100%
  );
  --pc-cta-grad: linear-gradient(
    115deg,
    #4F88EB 0%,
    #52B6DC 34%,
    #9B76DF 70%,
    #DF7AA8 100%
  );
  --pc-shimmer-anim: pc-prism-flow 7.5s ease-in-out infinite;

  /* Light Standard (Left-Sidebar: richer Sky Blue down left edge + sheerer 0.32 crystal sheet + crisp visible pane border!) */
  --pc-base-bg: #EAF3FF;
  --pc-canvas:
    radial-gradient(88% 86% at 4% 12%, rgba(92, 152, 244, 0.50), transparent 64%),
    radial-gradient(70% 64% at 90% 10%, rgba(136, 222, 212, 0.38), transparent 62%),
    radial-gradient(50% 42% at 46% 94%, rgba(244, 232, 174, 0.24), transparent 58%),
    radial-gradient(58% 52% at 82% 88%, rgba(210, 168, 238, 0.18), transparent 60%),
    radial-gradient(80% 74% at 95% 92%, rgba(176, 148, 242, 0.34), transparent 62%),
    linear-gradient(134deg, #E2EFFF 0%, #F1F8FF 38%, #F5F4FF 70%, #EFE9FF 100%);

  --pc-pane: rgba(255, 255, 255, 0.32);
  --pc-pane-border: rgba(92, 138, 228, 0.34);
  --pc-pane-shadow: 0 2px 18px -6px rgba(78, 122, 220, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.48);
  --pc-halo: rgba(88, 142, 232, 0.54);
  --pc-hair: rgba(88, 128, 218, 0.24);
  --pc-ring: 0 0 0 1px rgba(92, 146, 232, 0.54), 0 6px 22px rgba(110, 159, 238, 0.22);

  --pc-hero-pill: linear-gradient(135deg, rgba(110, 159, 238, 0.34), rgba(147, 212, 235, 0.30) 38%, rgba(182, 227, 211, 0.26) 66%, rgba(196, 166, 238, 0.32));
  --pc-hero-pill-hv: linear-gradient(135deg, rgba(110, 159, 238, 0.46), rgba(147, 212, 235, 0.42) 38%, rgba(182, 227, 211, 0.38) 66%, rgba(196, 166, 238, 0.44));
  --pc-nav-on: linear-gradient(135deg, rgba(110, 159, 238, 0.26), rgba(164, 224, 218, 0.20) 52%, rgba(196, 164, 236, 0.24));
  --pc-soft-hv: linear-gradient(135deg, rgba(110, 159, 238, 0.16), rgba(164, 224, 218, 0.14) 50%, rgba(196, 164, 236, 0.16));
  --pc-comp: rgba(255, 255, 255, 0.86);
  --pc-code: rgba(241, 246, 255, 0.78);
  --pc-wordmark-grad: linear-gradient(
    102deg,
    #447CE8 0%,
    #3BAAD2 26%,
    #52BA9A 48%,
    #986BD8 75%,
    #D96EA6 100%
  );
  --pc-wordmark-shadow: drop-shadow(0 6px 18px rgba(92, 146, 232, 0.20));
  /* Light Standard menu/popover (balanced translucent pastel aurora) */
  --pc-popover-bg:
    radial-gradient(80% 70% at 8% 6%, rgba(100, 158, 246, 0.20), transparent 64%),
    radial-gradient(62% 54% at 94% 12%, rgba(144, 224, 214, 0.14), transparent 62%),
    radial-gradient(50% 42% at 48% 96%, rgba(244, 232, 174, 0.10), transparent 60%),
    radial-gradient(80% 72% at 92% 94%, rgba(190, 156, 244, 0.20), transparent 64%),
    linear-gradient(138deg, rgba(246, 250, 255, 0.98) 0%, rgba(253, 254, 255, 0.98) 48%, rgba(249, 246, 255, 0.98) 100%);
  --pc-popover-shadow:
    0 12px 34px -8px rgba(72, 114, 220, 0.22),
    0 4px 14px -4px rgba(176, 142, 236, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.88);

  /* Settings & Overlay Modal — AGY V16 frosted silk-prism glass + tinted sky rail */
  --pc-overlay-backdrop: rgba(24, 34, 78, 0.16);
  --pc-overlay-bg:
    radial-gradient(66% 58% at 6% 8%, rgba(102, 162, 246, 0.24), transparent 62%),
    radial-gradient(54% 48% at 92% 10%, rgba(146, 224, 214, 0.18), transparent 60%),
    radial-gradient(44% 38% at 48% 96%, rgba(244, 232, 174, 0.14), transparent 58%),
    radial-gradient(68% 62% at 94% 92%, rgba(186, 154, 242, 0.24), transparent 62%),
    linear-gradient(136deg, #F4F9FF 0%, #FFFFFF 42%, #FCF9FF 76%, #F6F1FF 100%);
  --pc-overlay-sidebar:
    linear-gradient(180deg, rgba(214, 234, 255, 0.62) 0%, rgba(232, 242, 255, 0.50) 54%, rgba(238, 232, 255, 0.54) 100%);
  --pc-overlay-shadow:
    0 22px 60px -16px rgba(62, 102, 210, 0.28),
    0 6px 22px -6px rgba(164, 134, 232, 0.20),
    inset 0 1px 0 rgba(255, 255, 255, 0.86);
  --pc-card-active-bg:
    linear-gradient(132deg, rgba(110, 159, 238, 0.20) 0%, rgba(154, 222, 220, 0.15) 48%, rgba(210, 168, 240, 0.20) 100%);
  --pc-seg-track: rgba(214, 228, 252, 0.48);
  --pc-input-bg: rgba(255, 255, 255, 0.78);
  --pc-input-border: rgba(108, 148, 226, 0.34);
  --pc-switch-off-bg: rgba(182, 204, 242, 0.52);
  --pc-switch-off-border: rgba(108, 148, 226, 0.42);
  --pc-terminal-veil: rgba(255, 255, 255, 0.14);

  --ui-sidebar-surface-background: transparent;
  --ui-terminal-surface-background: transparent;
  --ui-editor-surface-background: transparent;

  --ui-blue: #467EE0;
  --ui-cyan: #3298BE;
  --ui-purple: #8B62CC;
  --ui-yellow: #C48A18;
  --ui-orange: #DC7B68;
  --ui-red: #D84B78;
  --ui-green: #2EA37E;

  --ui-selection-background: linear-gradient(90deg, rgba(110, 159, 238, 0.26), rgba(196, 164, 236, 0.26));
  --ui-selection-solid: rgba(129, 179, 245, 0.28);
  --ui-inline-code-background: rgba(110, 159, 238, 0.12);
  --ui-inline-code-foreground: #2E346E;
  --warm-glow: rgba(196, 164, 236, 0.24);

  --tool-memory-legendary-from: #5288E8;
  --tool-memory-legendary-mid: #DF7AA8;
  --tool-memory-legendary-to: #9E74DA;
  --tool-memory-legendary-glow: rgba(158, 116, 218, 0.30);

  background-color: var(--pc-base-bg);
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-intensity="subtle"] {
  --pc-canvas:
    radial-gradient(84% 80% at 4% 12%, rgba(96, 154, 242, 0.32), transparent 64%),
    radial-gradient(64% 58% at 90% 10%, rgba(142, 224, 214, 0.25), transparent 64%),
    radial-gradient(46% 38% at 46% 94%, rgba(244, 234, 182, 0.16), transparent 60%),
    radial-gradient(76% 70% at 95% 92%, rgba(180, 152, 240, 0.23), transparent 64%),
    linear-gradient(134deg, #ECF4FF 0%, #F5FAFF 38%, #F8F7FF 70%, #F4F0FF 100%);
  --pc-pane: rgba(255, 255, 255, 0.42);
  --pc-pane-border: rgba(92, 138, 228, 0.26);
  --pc-overlay-bg:
    radial-gradient(64% 56% at 6% 8%, rgba(104, 162, 246, 0.18), transparent 62%),
    radial-gradient(50% 44% at 92% 10%, rgba(148, 224, 214, 0.14), transparent 62%),
    radial-gradient(40% 34% at 48% 96%, rgba(244, 234, 180, 0.10), transparent 60%),
    radial-gradient(64% 58% at 94% 92%, rgba(188, 156, 242, 0.19), transparent 62%),
    linear-gradient(136deg, #F6FAFF 0%, #FFFFFF 44%, #FDFBFF 76%, #F8F4FF 100%);
  --pc-popover-bg:
    radial-gradient(76% 66% at 8% 6%, rgba(104, 162, 246, 0.12), transparent 64%),
    radial-gradient(58% 50% at 94% 12%, rgba(148, 224, 214, 0.08), transparent 62%),
    radial-gradient(76% 68% at 92% 94%, rgba(192, 160, 244, 0.12), transparent 64%),
    linear-gradient(138deg, rgba(250, 252, 255, 0.985) 0%, rgba(255, 255, 255, 0.985) 50%, rgba(252, 250, 255, 0.985) 100%);
  --pc-popover-shadow:
    0 10px 28px -8px rgba(72, 114, 220, 0.16),
    0 3px 10px -4px rgba(176, 142, 236, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  --pc-terminal-veil: rgba(255, 255, 255, 0.18);
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-intensity="vivid"] {
  --pc-canvas:
    radial-gradient(92% 88% at 4% 12%, rgba(84, 148, 246, 0.62), transparent 62%),
    radial-gradient(74% 68% at 90% 10%, rgba(124, 224, 210, 0.50), transparent 60%),
    radial-gradient(54% 46% at 46% 94%, rgba(244, 228, 160, 0.30), transparent 58%),
    radial-gradient(60% 54% at 80% 88%, rgba(210, 160, 240, 0.22), transparent 60%),
    radial-gradient(86% 78% at 95% 92%, rgba(170, 138, 246, 0.46), transparent 60%),
    linear-gradient(134deg, #D4E7FF 0%, #EAF4FF 38%, #F1EEFF 70%, #E7DFFF 100%);
  --pc-pane: rgba(255, 255, 255, 0.22);
  --pc-pane-border: rgba(84, 132, 228, 0.42);
  --pc-overlay-bg:
    radial-gradient(70% 62% at 6% 8%, rgba(92, 154, 248, 0.32), transparent 60%),
    radial-gradient(58% 52% at 92% 10%, rgba(132, 226, 214, 0.24), transparent 58%),
    radial-gradient(48% 42% at 48% 96%, rgba(244, 228, 164, 0.18), transparent 58%),
    radial-gradient(74% 68% at 94% 92%, rgba(178, 144, 246, 0.32), transparent 60%),
    linear-gradient(136deg, #EDF5FF 0%, #FAFDFE 40%, #F9F5FF 74%, #EFE8FF 100%);
  --pc-popover-bg:
    radial-gradient(84% 72% at 8% 6%, rgba(94, 154, 248, 0.30), transparent 64%),
    radial-gradient(66% 58% at 94% 12%, rgba(136, 224, 214, 0.22), transparent 62%),
    radial-gradient(56% 48% at 48% 96%, rgba(244, 230, 168, 0.16), transparent 60%),
    radial-gradient(84% 76% at 92% 94%, rgba(186, 148, 246, 0.30), transparent 64%),
    linear-gradient(138deg, rgba(240, 247, 255, 0.97) 0%, rgba(251, 253, 255, 0.97) 46%, rgba(244, 239, 255, 0.97) 100%);
  --pc-popover-shadow:
    0 14px 36px -8px rgba(72, 114, 220, 0.28),
    0 4px 16px -4px rgba(176, 142, 236, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.86);
  --pc-terminal-veil: rgba(255, 255, 255, 0.08);
}

/* ── RIGHT-SIDEBAR MODE (Light) — Rich Sky Top-Right + Cool Aqua-Mint/Lavender Bottom-Right (ZERO reddish cast!) ── */
:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"] {
  --pc-canvas:
    radial-gradient(88% 86% at 96% 12%, rgba(92, 152, 244, 0.50), transparent 64%),
    radial-gradient(64% 58% at 88% 58%, rgba(146, 224, 214, 0.28), transparent 62%),
    radial-gradient(76% 70% at 94% 94%, rgba(174, 148, 240, 0.30), transparent 62%),
    radial-gradient(70% 64% at 10% 10%, rgba(138, 216, 236, 0.38), transparent 62%),
    radial-gradient(50% 42% at 54% 94%, rgba(244, 232, 174, 0.24), transparent 58%),
    radial-gradient(78% 72% at 5% 92%, rgba(180, 150, 242, 0.34), transparent 62%),
    linear-gradient(226deg, #E2EFFF 0%, #F1F8FF 38%, #F5F4FF 70%, #EFE9FF 100%);
  --pc-hero-pill: linear-gradient(225deg, rgba(110, 159, 238, 0.36), rgba(147, 212, 235, 0.32) 38%, rgba(182, 227, 211, 0.26) 66%, rgba(196, 168, 238, 0.32));
  --pc-hero-pill-hv: linear-gradient(225deg, rgba(110, 159, 238, 0.48), rgba(147, 212, 235, 0.44) 38%, rgba(182, 227, 211, 0.38) 66%, rgba(196, 168, 238, 0.44));
  --pc-nav-on: linear-gradient(225deg, rgba(110, 159, 238, 0.26), rgba(164, 224, 218, 0.20) 52%, rgba(196, 164, 236, 0.24));
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"][data-pc-intensity="subtle"] {
  --pc-canvas:
    radial-gradient(84% 80% at 96% 12%, rgba(96, 154, 242, 0.32), transparent 64%),
    radial-gradient(60% 54% at 88% 58%, rgba(148, 224, 214, 0.18), transparent 64%),
    radial-gradient(72% 66% at 94% 94%, rgba(176, 150, 240, 0.20), transparent 64%),
    radial-gradient(64% 58% at 10% 10%, rgba(142, 216, 236, 0.25), transparent 64%),
    radial-gradient(46% 38% at 54% 94%, rgba(244, 234, 182, 0.16), transparent 60%),
    radial-gradient(74% 68% at 5% 92%, rgba(184, 154, 240, 0.22), transparent 64%),
    linear-gradient(226deg, #ECF4FF 0%, #F5FAFF 38%, #F8F7FF 70%, #F4F0FF 100%);
  --pc-pane: rgba(255, 255, 255, 0.42);
  --pc-pane-border: rgba(92, 138, 228, 0.26);
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"][data-pc-intensity="vivid"] {
  --pc-canvas:
    radial-gradient(92% 88% at 96% 12%, rgba(84, 148, 246, 0.62), transparent 62%),
    radial-gradient(70% 64% at 88% 58%, rgba(136, 226, 210, 0.38), transparent 60%),
    radial-gradient(82% 74% at 94% 94%, rgba(168, 140, 244, 0.40), transparent 60%),
    radial-gradient(76% 68% at 10% 10%, rgba(126, 218, 238, 0.50), transparent 60%),
    radial-gradient(54% 46% at 54% 94%, rgba(244, 228, 160, 0.30), transparent 58%),
    radial-gradient(84% 76% at 5% 92%, rgba(174, 142, 246, 0.46), transparent 60%),
    linear-gradient(226deg, #D4E7FF 0%, #EAF4FF 38%, #F1EEFF 70%, #E7DFFF 100%);
  --pc-pane: rgba(255, 255, 255, 0.22);
  --pc-pane-border: rgba(84, 132, 228, 0.42);
}

/* ── DARK MODE (Default / Left-Sidebar) ──────────────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"].dark {
  --pc-prism-grad: linear-gradient(
    112deg,
    #6E9FEE 0%,
    #93D4EB 22%,
    #B6E3D3 44%,
    #F5E8B1 64%,
    #F4ACCF 82%,
    #B492E0 100%
  );
  --pc-prism-loop: linear-gradient(
    115deg,
    #6E9FEE 0%,
    #93D4EB 18%,
    #B6E3D3 34%,
    #F5E8B1 50%,
    #F4ACCF 66%,
    #B492E0 82%,
    #6E9FEE 100%
  );
  --pc-vertical-prism: linear-gradient(
    180deg,
    #6E9FEE 0%,
    #93D4EB 24%,
    #B6E3D3 46%,
    #F5E8B1 66%,
    #F4ACCF 84%,
    #B492E0 100%
  );
  --pc-heading-grad: linear-gradient(
    102deg,
    #81B3F5 0%,
    #93D4EB 28%,
    #B6E3D3 52%,
    #F5E8B1 72%,
    #F4ACCF 92%
  );
  --pc-cta-grad: linear-gradient(
    115deg,
    #4084EC 0%,
    #6C80EA 48%,
    #BC72D8 100%
  );

  --pc-base-bg: #131838;
  --pc-canvas:
    radial-gradient(84% 78% at 5% 8%, rgba(110, 159, 238, 0.44), transparent 58%),
    radial-gradient(66% 62% at 88% 12%, rgba(182, 227, 211, 0.17), transparent 62%),
    radial-gradient(54% 48% at 72% 86%, rgba(245, 232, 177, 0.15), transparent 60%),
    radial-gradient(82% 76% at 95% 92%, rgba(210, 134, 218, 0.34), transparent 62%),
    linear-gradient(134deg, #101A3E 0%, #1C204C 48%, #2A1E4E 100%);

  --pc-pane: rgba(14, 18, 46, 0.16);
  --pc-pane-border: rgba(147, 212, 235, 0.28);
  --pc-pane-shadow: 0 2px 20px -6px rgba(6, 10, 28, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.09);
  --pc-halo: rgba(147, 212, 235, 0.54);
  --pc-hair: rgba(166, 208, 248, 0.14);
  --pc-ring: 0 0 0 1px rgba(147, 212, 235, 0.58), 0 6px 24px rgba(110, 159, 238, 0.28);

  --pc-hero-pill: linear-gradient(135deg, rgba(64, 132, 236, 0.90), rgba(108, 128, 234, 0.88) 52%, rgba(188, 114, 216, 0.88));
  --pc-hero-pill-hv: linear-gradient(135deg, rgba(86, 152, 252, 0.98), rgba(126, 146, 246, 0.96) 52%, rgba(216, 132, 234, 0.96));
  --pc-nav-on: linear-gradient(135deg, rgba(110, 159, 238, 0.28), rgba(147, 212, 235, 0.16) 52%, rgba(210, 156, 224, 0.24));
  --pc-soft-hv: linear-gradient(135deg, rgba(110, 159, 238, 0.16), rgba(182, 227, 211, 0.10) 50%, rgba(210, 156, 228, 0.15));
  --pc-comp: linear-gradient(135deg, rgba(20, 28, 64, 0.78), rgba(42, 30, 72, 0.78));
  --pc-code: rgba(14, 18, 46, 0.62);
  --pc-wordmark-grad: linear-gradient(
    102deg,
    #7AB0FA 0%,
    #8CE0F4 26%,
    #B4EAD6 48%,
    #F4E4A8 70%,
    #F4A6CE 88%,
    #C4A4F4 100%
  );
  --pc-wordmark-shadow: drop-shadow(0 6px 22px rgba(120, 172, 250, 0.28));
  /* Dark Standard menu/popover */
  --pc-popover-bg:
    radial-gradient(80% 70% at 8% 6%, rgba(110, 159, 238, 0.22), transparent 62%),
    radial-gradient(60% 52% at 94% 12%, rgba(147, 212, 235, 0.12), transparent 60%),
    radial-gradient(80% 72% at 92% 94%, rgba(206, 138, 226, 0.22), transparent 62%),
    linear-gradient(138deg, rgba(20, 27, 64, 0.975) 0%, rgba(25, 29, 70, 0.975) 52%, rgba(40, 28, 72, 0.975) 100%);
  --pc-popover-shadow:
    0 14px 38px -8px rgba(4, 8, 26, 0.62),
    0 4px 16px -4px rgba(110, 159, 238, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.12);

  /* Settings & Overlay Modal (Dark) */
  --pc-overlay-backdrop: rgba(6, 10, 28, 0.44);
  --pc-overlay-bg:
    radial-gradient(66% 58% at 6% 8%, rgba(110, 159, 238, 0.30), transparent 60%),
    radial-gradient(54% 48% at 92% 10%, rgba(147, 212, 235, 0.16), transparent 60%),
    radial-gradient(46% 40% at 50% 96%, rgba(245, 232, 177, 0.10), transparent 58%),
    radial-gradient(68% 62% at 94% 92%, rgba(196, 136, 224, 0.28), transparent 60%),
    linear-gradient(136deg, #131B42 0%, #19214D 46%, #241F52 78%, #2C1F54 100%);
  --pc-overlay-sidebar:
    linear-gradient(180deg, rgba(16, 24, 62, 0.72) 0%, rgba(20, 26, 62, 0.62) 56%, rgba(30, 24, 66, 0.66) 100%);
  --pc-overlay-shadow:
    0 24px 64px -14px rgba(4, 8, 24, 0.68),
    0 6px 26px -6px rgba(110, 159, 238, 0.24),
    inset 0 1px 0 rgba(255, 255, 255, 0.10);
  --pc-card-active-bg:
    linear-gradient(132deg, rgba(110, 159, 238, 0.24) 0%, rgba(147, 212, 235, 0.14) 48%, rgba(210, 156, 228, 0.22) 100%);
  --pc-seg-track: rgba(16, 22, 54, 0.62);
  --pc-input-bg: rgba(18, 24, 58, 0.74);
  --pc-input-border: rgba(147, 212, 235, 0.28);
  --pc-switch-off-bg: rgba(44, 56, 108, 0.72);
  --pc-switch-off-border: rgba(147, 212, 235, 0.30);
  --pc-terminal-veil: rgba(12, 16, 42, 0.12);

  --ui-sidebar-surface-background: transparent;
  --ui-terminal-surface-background: transparent;
  --ui-editor-surface-background: transparent;

  --ui-blue: #7CB8F8;
  --ui-cyan: #93D4EB;
  --ui-purple: #B492E0;
  --ui-yellow: #F5E8B1;
  --ui-orange: #F2A88C;
  --ui-red: #F47B9C;
  --ui-green: #8CE0C4;

  --ui-selection-solid: rgba(129, 179, 245, 0.34);
  --ui-inline-code-background: rgba(110, 159, 238, 0.16);
  --ui-inline-code-foreground: #DCEAFF;
  --warm-glow: rgba(210, 156, 228, 0.28);

  background-color: var(--pc-base-bg);
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-intensity="subtle"] {
  --pc-canvas:
    radial-gradient(82% 76% at 5% 8%, rgba(110, 159, 238, 0.28), transparent 60%),
    radial-gradient(64% 58% at 88% 12%, rgba(182, 227, 211, 0.11), transparent 64%),
    radial-gradient(56% 48% at 72% 86%, rgba(245, 232, 177, 0.09), transparent 62%),
    radial-gradient(80% 74% at 95% 92%, rgba(206, 134, 218, 0.22), transparent 64%),
    linear-gradient(134deg, #101838 0%, #191D44 50%, #251C44 100%);
  --pc-pane: rgba(14, 18, 44, 0.22);
  --pc-popover-bg:
    radial-gradient(74% 64% at 8% 6%, rgba(110, 159, 238, 0.13), transparent 64%),
    radial-gradient(74% 66% at 92% 94%, rgba(206, 138, 226, 0.13), transparent 64%),
    linear-gradient(138deg, rgba(20, 25, 58, 0.985) 0%, rgba(24, 28, 64, 0.985) 54%, rgba(34, 26, 64, 0.985) 100%);
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-intensity="vivid"] {
  --pc-canvas:
    radial-gradient(90% 82% at 4% 6%, rgba(110, 159, 238, 0.56), transparent 56%),
    radial-gradient(70% 64% at 88% 12%, rgba(162, 232, 216, 0.24), transparent 60%),
    radial-gradient(58% 52% at 72% 86%, rgba(248, 232, 166, 0.22), transparent 58%),
    radial-gradient(88% 80% at 96% 92%, rgba(224, 134, 224, 0.44), transparent 60%),
    linear-gradient(134deg, #101E4C 0%, #20245A 48%, #32225C 100%);
  --pc-pane: rgba(14, 18, 48, 0.09);
  --pc-popover-bg:
    radial-gradient(84% 72% at 8% 6%, rgba(110, 159, 238, 0.32), transparent 62%),
    radial-gradient(64% 56% at 94% 12%, rgba(147, 212, 235, 0.18), transparent 60%),
    radial-gradient(84% 76% at 92% 94%, rgba(212, 138, 230, 0.32), transparent 62%),
    linear-gradient(138deg, rgba(20, 27, 68, 0.97) 0%, rgba(27, 31, 76, 0.97) 52%, rgba(46, 28, 80, 0.97) 100%);
}

/* ── RIGHT-SIDEBAR MODE (Dark) — Sky Blue Top-Right + Cool Aqua/Lavender Bottom-Right ── */
:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-side="right"] {
  --pc-canvas:
    radial-gradient(84% 78% at 95% 8%, rgba(110, 159, 238, 0.44), transparent 58%),
    radial-gradient(62% 56% at 88% 58%, rgba(147, 212, 235, 0.16), transparent 62%),
    radial-gradient(74% 68% at 94% 94%, rgba(174, 142, 232, 0.28), transparent 62%),
    radial-gradient(66% 62% at 12% 12%, rgba(182, 227, 211, 0.18), transparent 62%),
    radial-gradient(54% 48% at 28% 86%, rgba(245, 232, 177, 0.15), transparent 60%),
    radial-gradient(78% 72% at 5% 92%, rgba(212, 138, 220, 0.32), transparent 62%),
    linear-gradient(226deg, #101A3E 0%, #1C204C 48%, #261E4D 100%);
  --pc-hero-pill: linear-gradient(225deg, rgba(64, 132, 236, 0.90), rgba(108, 128, 234, 0.88) 52%, rgba(176, 124, 222, 0.88));
  --pc-hero-pill-hv: linear-gradient(225deg, rgba(86, 152, 252, 0.98), rgba(126, 146, 246, 0.96) 52%, rgba(202, 142, 238, 0.96));
  --pc-nav-on: linear-gradient(225deg, rgba(110, 159, 238, 0.28), rgba(147, 212, 235, 0.16) 52%, rgba(186, 150, 232, 0.24));
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-side="right"][data-pc-intensity="subtle"] {
  --pc-canvas:
    radial-gradient(80% 74% at 95% 8%, rgba(110, 159, 238, 0.28), transparent 60%),
    radial-gradient(70% 64% at 94% 94%, rgba(174, 142, 232, 0.18), transparent 64%),
    radial-gradient(62% 58% at 12% 12%, rgba(182, 227, 211, 0.11), transparent 64%),
    radial-gradient(52% 46% at 28% 86%, rgba(245, 232, 177, 0.09), transparent 62%),
    radial-gradient(74% 68% at 5% 92%, rgba(212, 138, 220, 0.20), transparent 64%),
    linear-gradient(226deg, #101838 0%, #191D44 50%, #231C44 100%);
  --pc-pane: rgba(14, 18, 44, 0.22);
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-side="right"][data-pc-intensity="vivid"] {
  --pc-canvas:
    radial-gradient(90% 82% at 96% 6%, rgba(110, 159, 238, 0.56), transparent 56%),
    radial-gradient(68% 62% at 88% 58%, rgba(147, 220, 238, 0.24), transparent 60%),
    radial-gradient(80% 72% at 94% 94%, rgba(180, 142, 240, 0.38), transparent 60%),
    radial-gradient(70% 64% at 12% 12%, rgba(162, 232, 216, 0.24), transparent 60%),
    radial-gradient(58% 52% at 28% 86%, rgba(248, 232, 166, 0.22), transparent 58%),
    radial-gradient(84% 76% at 4% 92%, rgba(224, 138, 228, 0.42), transparent 60%),
    linear-gradient(226deg, #101E4C 0%, #20245A 48%, #2E225B 100%);
  --pc-pane: rgba(14, 18, 48, 0.09);
}

/* ── Independent 3-Tier Menu/Popover Intensity Overrides (overrides background intensity when set) ── */
:root[data-hermes-theme="${THEME_ID}"][data-pc-menu-intensity="subtle"] {
  --pc-popover-bg:
    radial-gradient(76% 66% at 8% 6%, rgba(104, 162, 246, 0.12), transparent 64%),
    radial-gradient(58% 50% at 94% 12%, rgba(148, 224, 214, 0.08), transparent 62%),
    radial-gradient(76% 68% at 92% 94%, rgba(192, 160, 244, 0.12), transparent 64%),
    linear-gradient(138deg, rgba(250, 252, 255, 0.985) 0%, rgba(255, 255, 255, 0.985) 50%, rgba(252, 250, 255, 0.985) 100%);
  --pc-popover-shadow:
    0 10px 28px -8px rgba(72, 114, 220, 0.16),
    0 3px 10px -4px rgba(176, 142, 236, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-menu-intensity="standard"] {
  --pc-popover-bg:
    radial-gradient(80% 70% at 8% 6%, rgba(100, 158, 246, 0.20), transparent 64%),
    radial-gradient(62% 54% at 94% 12%, rgba(144, 224, 214, 0.14), transparent 62%),
    radial-gradient(50% 42% at 48% 96%, rgba(244, 232, 174, 0.10), transparent 60%),
    radial-gradient(80% 72% at 92% 94%, rgba(190, 156, 244, 0.20), transparent 64%),
    linear-gradient(138deg, rgba(246, 250, 255, 0.98) 0%, rgba(253, 254, 255, 0.98) 48%, rgba(249, 246, 255, 0.98) 100%);
  --pc-popover-shadow:
    0 12px 34px -8px rgba(72, 114, 220, 0.22),
    0 4px 14px -4px rgba(176, 142, 236, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.88);
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-menu-intensity="vivid"] {
  --pc-popover-bg:
    radial-gradient(84% 72% at 8% 6%, rgba(94, 154, 248, 0.30), transparent 64%),
    radial-gradient(66% 58% at 94% 12%, rgba(136, 224, 214, 0.22), transparent 62%),
    radial-gradient(56% 48% at 48% 96%, rgba(244, 230, 168, 0.16), transparent 60%),
    radial-gradient(84% 76% at 92% 94%, rgba(186, 148, 246, 0.30), transparent 64%),
    linear-gradient(138deg, rgba(240, 247, 255, 0.97) 0%, rgba(251, 253, 255, 0.97) 46%, rgba(244, 239, 255, 0.97) 100%);
  --pc-popover-shadow:
    0 14px 36px -8px rgba(72, 114, 220, 0.28),
    0 4px 16px -4px rgba(176, 142, 236, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.86);
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-menu-intensity="subtle"] {
  --pc-popover-bg:
    radial-gradient(74% 64% at 8% 6%, rgba(110, 159, 238, 0.13), transparent 64%),
    radial-gradient(74% 66% at 92% 94%, rgba(206, 138, 226, 0.13), transparent 64%),
    linear-gradient(138deg, rgba(20, 25, 58, 0.985) 0%, rgba(24, 28, 64, 0.985) 54%, rgba(34, 26, 64, 0.985) 100%);
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-menu-intensity="standard"] {
  --pc-popover-bg:
    radial-gradient(80% 70% at 8% 6%, rgba(110, 159, 238, 0.22), transparent 62%),
    radial-gradient(60% 52% at 94% 12%, rgba(147, 212, 235, 0.12), transparent 60%),
    radial-gradient(80% 72% at 92% 94%, rgba(206, 138, 226, 0.22), transparent 62%),
    linear-gradient(138deg, rgba(20, 27, 64, 0.975) 0%, rgba(25, 29, 70, 0.975) 52%, rgba(40, 28, 72, 0.975) 100%);
}

:root[data-hermes-theme="${THEME_ID}"].dark[data-pc-menu-intensity="vivid"] {
  --pc-popover-bg:
    radial-gradient(84% 72% at 8% 6%, rgba(110, 159, 238, 0.32), transparent 62%),
    radial-gradient(64% 56% at 94% 12%, rgba(147, 212, 235, 0.18), transparent 60%),
    radial-gradient(84% 76% at 92% 94%, rgba(212, 138, 230, 0.32), transparent 62%),
    linear-gradient(138deg, rgba(20, 27, 68, 0.97) 0%, rgba(27, 31, 76, 0.97) 52%, rgba(46, 28, 80, 0.97) 100%);
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-shimmer="off"] {
  --pc-shimmer-anim: none;
}

:root[data-hermes-theme="${THEME_ID}"] *::selection {
  background: var(--ui-selection-solid);
}

/* ── 1. Full-Window GPU-Isolated Aurora Frame (Topbar + Sidebar + Statusbar) ── */
:root[data-hermes-theme="${THEME_ID}"]::before {
  content: '';
  position: fixed;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  background-color: var(--pc-base-bg);
  background-image: var(--pc-canvas);
  background-size: 100% 100%;
  background-repeat: no-repeat;
  transform: translateZ(0);
  will-change: transform;
  contain: strict;
}

/* Make ALL outer frame shells 100% transparent so the full aurora blooms across Topbar + Sidebar + Statusbar! */
:root[data-hermes-theme="${THEME_ID}"] body,
:root[data-hermes-theme="${THEME_ID}"] #root,
:root[data-hermes-theme="${THEME_ID}"] #root > div,
:root[data-hermes-theme="${THEME_ID}"] #root > div > div,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-wrapper"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-wrapper"] > div,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-wrapper"] div.w-screen.h-screen,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-inset"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-inner"],
:root[data-hermes-theme="${THEME_ID}"] [data-tree-group],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-bounds"],
:root[data-hermes-theme="${THEME_ID}"] [data-chat-surface] > div.bg-\\(--ui-chat-surface-background\\),
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-bounds"] > div.bg-background {
  background: transparent !important;
  background-color: transparent !important;
  background-image: none !important;
}

/* Floating Rounded Sheer-Crystal Chat Sheet — crisp jewel border + soft glass elevation matching AGY V16! */
:root[data-hermes-theme="${THEME_ID}"] [data-chat-surface] {
  background: var(--pc-pane) !important;
  background-image: none !important;
  border: 1px solid var(--pc-pane-border, var(--pc-hair)) !important;
  border-radius: 12px !important;
  margin: 2px 6px 4px 2px !important;
  height: calc(100% - 6px) !important;
  width: calc(100% - 8px) !important;
  box-shadow: var(--pc-pane-shadow) !important;
  contain: style;
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"] [data-chat-surface] {
  margin: 2px 2px 4px 6px !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar"] {
  border-color: transparent !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-root"] > .pointer-events-none {
  background: transparent !important;
}

/* ── 2. Sidebar Hero "新建会话" 4-Stop Rainbow Pill, Pastel Hover & Active Rail ── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-content"] > [data-slot="sidebar-group"]:first-child [data-slot="sidebar-menu-item"]:first-child [data-sidebar="menu-button"] {
  background: var(--pc-hero-pill) !important;
  border: 1px solid var(--pc-halo) !important;
  border-radius: 9px !important;
  color: #262354 !important;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.36), 0 4px 14px -4px rgba(82, 136, 232, 0.24) !important;
  margin-bottom: 4px;
  transition: background 150ms ease, box-shadow 150ms ease !important;
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="sidebar-content"] > [data-slot="sidebar-group"]:first-child [data-slot="sidebar-menu-item"]:first-child [data-sidebar="menu-button"] {
  color: #F8FBFF !important;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 4px 16px -4px rgba(16, 24, 64, 0.42) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-content"] > [data-slot="sidebar-group"]:first-child [data-slot="sidebar-menu-item"]:first-child [data-sidebar="menu-button"]:hover {
  background: var(--pc-hero-pill-hv) !important;
  box-shadow: var(--pc-ring) !important;
}

/* Soft pastel hover on all sidebar items */
:root[data-hermes-theme="${THEME_ID}"] .row-hover:hover:not(.bg-\\(--ui-row-active-background\\)),
:root[data-hermes-theme="${THEME_ID}"] [data-sidebar="menu-button"]:hover:not([data-active="true"]) {
  background: var(--pc-soft-hv) !important;
  border-radius: 8px;
}

/* Active session row in sidebar: crystal gradient pill + signature 3px 6-stop rainbow rail */
:root[data-hermes-theme="${THEME_ID}"] .row-hover.bg-\\(--ui-row-active-background\\),
:root[data-hermes-theme="${THEME_ID}"] [data-sidebar="menu-button"][data-active="true"] {
  position: relative;
  background: var(--pc-nav-on) !important;
  border-radius: 8px !important;
  box-shadow: inset 0 0 0 1px var(--pc-halo), inset 0 1px 0 rgba(255, 255, 255, 0.24) !important;
}

:root[data-hermes-theme="${THEME_ID}"] .row-hover.bg-\\(--ui-row-active-background\\)::before,
:root[data-hermes-theme="${THEME_ID}"] [data-sidebar="menu-button"][data-active="true"]::before {
  content: '';
  position: absolute;
  left: 3px;
  top: 20%;
  bottom: 20%;
  width: 3px;
  border-radius: 999px;
  background: var(--pc-vertical-prism);
  pointer-events: none;
}

/* In Right-Sidebar mode, mirror the 3px rainbow rail onto the right outer edge (clear of the left status dot!) */
:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"] .row-hover.bg-\\(--ui-row-active-background\\)::before,
:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"] [data-sidebar="menu-button"][data-active="true"]::before {
  left: auto;
  right: 3px;
}

/* ── 3. Zero-Leak User Bubble Wrapper & Iridescent Silk User Bubble ─────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_user-message-root"] {
  background: transparent !important;
  background-color: transparent !important;
  background-image: none !important;
}

:root[data-hermes-theme="${THEME_ID}"] .composer-human-message {
  position: relative;
  border: 1.25px solid transparent !important;
  background:
    linear-gradient(
      118deg,
      rgba(255, 255, 255, 0.94) 0%,
      rgba(244, 249, 255, 0.94) 48%,
      rgba(250, 244, 255, 0.93) 100%
    ) padding-box,
    var(--pc-prism-grad) border-box !important;
  box-shadow:
    0 2px 12px -4px rgba(110, 159, 238, 0.20),
    0 1px 6px -2px rgba(214, 160, 224, 0.16);
  transition: box-shadow 180ms ease;
}

:root[data-hermes-theme="${THEME_ID}"] .composer-human-message:hover {
  box-shadow:
    0 4px 16px -4px rgba(110, 159, 238, 0.28),
    0 2px 10px -2px rgba(214, 160, 224, 0.24);
}

:root[data-hermes-theme="${THEME_ID}"].dark .composer-human-message {
  border: 1.25px solid transparent !important;
  background:
    linear-gradient(
      118deg,
      rgba(22, 30, 72, 0.94) 0%,
      rgba(26, 30, 72, 0.94) 52%,
      rgba(42, 28, 74, 0.93) 100%
    ) padding-box,
    var(--pc-prism-grad) border-box !important;
  box-shadow:
    0 4px 16px -4px rgba(110, 159, 238, 0.30),
    0 2px 10px -2px rgba(214, 160, 228, 0.22);
}

:root[data-hermes-theme="${THEME_ID}"].dark .composer-human-message:hover {
  box-shadow:
    0 6px 20px -4px rgba(147, 212, 235, 0.36),
    0 3px 12px -2px rgba(214, 160, 228, 0.28);
}

/* ── 4. Living Iridescent Composer Input Surface ────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"] {
  background: var(--pc-comp) !important;
  border-color: transparent !important;
  box-shadow:
    0 6px 24px -10px rgba(110, 159, 238, 0.24),
    0 4px 18px -10px rgba(214, 160, 224, 0.20),
    0 1px 3px rgba(28, 35, 80, 0.06);
  transition: box-shadow 220ms ease;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 20;
  padding: 1.5px;
  border-radius: inherit;
  background: var(--pc-prism-loop);
  background-size: 280% 280%;
  background-position: 18% 50%;
  opacity: 0.78;
  -webkit-mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  mask-composite: exclude;
  pointer-events: none;
  transition: opacity 220ms ease;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]:hover::after,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]:focus-within::after {
  opacity: 1;
  animation: var(--pc-shimmer-anim);
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]:focus-within {
  box-shadow:
    0 0 0 3px rgba(110, 159, 238, 0.16),
    -8px 8px 28px -10px rgba(110, 159, 238, 0.34),
    8px 8px 28px -10px rgba(214, 160, 224, 0.30);
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="composer-surface"]:focus-within {
  box-shadow:
    0 0 0 3px rgba(147, 212, 235, 0.18),
    -10px 8px 34px -10px rgba(147, 212, 235, 0.36),
    10px 8px 34px -10px rgba(214, 160, 228, 0.34);
}

/* ── 5. Iridescent Popovers, Context Menus, Dropdowns, Command Palette, Completion Drawers, Sheets, Toasts & Modals ── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="popover-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-sub-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-sub-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="select-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dialog-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sheet-content"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="command-dialog"],
:root[data-hermes-theme="${THEME_ID}"] [role="dialog"].rounded-xl:not([data-overlay-surface]),
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-completion-drawer"],
:root[data-hermes-theme="${THEME_ID}"] [data-floating-pane],
:root[data-hermes-theme="${THEME_ID}"] div.fixed.rounded-xl.shadow-nous,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="tool-approval-fallback"] > div,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="thread-timeline-popover"],
:root[data-hermes-theme="${THEME_ID}"] body > div[role="region"] [data-slot="alert"],
:root[data-hermes-theme="${THEME_ID}"] div[role="search"].fixed.right-4 {
  background: var(--pc-popover-bg) !important;
  border: 1px solid var(--pc-halo) !important;
  box-shadow: var(--pc-popover-shadow) !important;
}

/* Keep DialogContent banner variant's inner wrapper transparent so the outer iridescent shell shows through cleanly */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dialog-content"] > div.relative.z-10.rounded-xl {
  background: transparent !important;
  border-color: transparent !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-separator"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-separator"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="command-separator"] {
  background: linear-gradient(90deg, transparent, var(--pc-hair) 16%, var(--pc-halo) 50%, var(--pc-hair) 84%, transparent) !important;
}

/* ── 6. Primary Buttons, Composer Orb & Arc Buttons (never touch destructive red!) ── */
:root[data-hermes-theme="${THEME_ID}"] button[data-variant="default"]:not([data-sidebar="menu-button"]):not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] [data-slot="button"][data-variant="default"]:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] button.bg-primary.text-primary-foreground:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] .btn-arc:not(:disabled) {
  background-color: transparent !important;
  background-image: var(--pc-cta-grad) !important;
  background-size: 200% 200%;
  background-position: 0% 50%;
  color: #ffffff !important;
  border-color: transparent !important;
  box-shadow:
    0 2px 10px -2px rgba(110, 159, 238, 0.40),
    0 1px 6px -2px rgba(214, 160, 224, 0.32),
    inset 0 1px 0 rgba(255, 255, 255, 0.28);
  transition: background-position 320ms ease, filter 160ms ease, box-shadow 200ms ease, transform 140ms ease;
}

:root[data-hermes-theme="${THEME_ID}"] button[data-variant="default"]:not([data-sidebar="menu-button"]):hover:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] [data-slot="button"][data-variant="default"]:hover:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] button.bg-primary.text-primary-foreground:hover:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] .btn-arc:hover:not(:disabled) {
  background-position: 100% 50%;
  filter: brightness(1.06) saturate(1.08);
  box-shadow:
    0 4px 16px -2px rgba(110, 159, 238, 0.50),
    0 2px 10px -2px rgba(214, 160, 224, 0.42),
    inset 0 1px 0 rgba(255, 255, 255, 0.36);
}

:root[data-hermes-theme="${THEME_ID}"] button[data-variant="default"]:not([data-sidebar="menu-button"]):disabled,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="button"][data-variant="default"]:disabled {
  background-image: var(--pc-cta-grad) !important;
  color: #ffffff !important;
  opacity: 0.44 !important;
}

/* ── 7. Bottom Statusbar Transparent Frame + Prismatic Hairline Rail ─────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="statusbar"] {
  position: relative;
  background: transparent !important;
  background-image: none !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="statusbar"]::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 1.5px;
  background: var(--pc-prism-grad);
  opacity: 0.78;
  pointer-events: none;
}

/* ── 8. Welcome "HERMES AGENT" Wordmark, Markdown Headings, Blockquotes & Code Cards ── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_intro"] .fit-text {
  mix-blend-mode: normal !important;
  filter: var(--pc-wordmark-shadow);
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_intro"] .fit-text > :not([aria-hidden]) > * {
  background-image: var(--pc-wordmark-grad) !important;
  background-size: 165% 100%;
  background-position: 15% 50%;
  -webkit-background-clip: text !important;
  background-clip: text !important;
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  animation: var(--pc-shimmer-anim);
  animation-duration: 11s;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_assistant-message-content"] .aui-md :where(h1, h2) {
  background-image: var(--pc-heading-grad);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  width: fit-content;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_assistant-message-content"] .aui-md blockquote {
  position: relative;
  border-left: 3px solid transparent;
  border-image: var(--pc-vertical-prism) 1;
  background: var(--pc-soft-hv);
  border-radius: 0 0.5rem 0.5rem 0;
  padding-block: 0.35rem;
  padding-inline: 0.75rem;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="code-card"] {
  background: var(--pc-code) !important;
  border-color: var(--pc-hair) !important;
  box-shadow: inset 0 1.5px 0 0 rgba(122, 168, 255, 0.28);
}

/* ── 9. Prismatic Scrollbars, Arc Rings & Jump Button ───────────────────── */
:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt::-webkit-scrollbar-thumb,
:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt *:not(.scrollbar-overlay)::-webkit-scrollbar-thumb,
:root[data-hermes-theme="${THEME_ID}"] .dt-portal-scrollbar::-webkit-scrollbar-thumb {
  background: linear-gradient(
    180deg,
    rgba(110, 159, 238, 0.48) 0%,
    rgba(140, 212, 194, 0.44) 50%,
    rgba(196, 158, 232, 0.48) 100%
  );
  border-radius: 999px;
}

:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt::-webkit-scrollbar-thumb:hover,
:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt *:not(.scrollbar-overlay)::-webkit-scrollbar-thumb:hover,
:root[data-hermes-theme="${THEME_ID}"] .dt-portal-scrollbar::-webkit-scrollbar-thumb:hover {
  background: linear-gradient(
    180deg,
    rgba(82, 136, 232, 0.82) 0%,
    rgba(106, 200, 168, 0.78) 50%,
    rgba(182, 138, 228, 0.82) 100%
  );
}

:root[data-hermes-theme="${THEME_ID}"] .arc-border,
:root[data-hermes-theme="${THEME_ID}"].dark .arc-border {
  --arc-c0: #6E9FEE;
  --arc-c1: #B6E3D3;
  --arc-c2: #B492E0;
}

:root[data-hermes-theme="${THEME_ID}"] .thread-jump-button {
  background: var(--pc-popover-bg) !important;
  border-color: var(--pc-halo);
  box-shadow:
    0 4px 16px -4px rgba(110, 159, 238, 0.28),
    0 2px 10px -4px rgba(196, 158, 232, 0.22);
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-usage-bar"] {
  box-shadow: 0 0 0 1px var(--pc-hair);
}

/* ── 10. Settings & All Overlay Modals (Antigravity V16 Frosted Prism Twin!) ── */
:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] {
  background-color: var(--pc-overlay-backdrop) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] > div {
  background: var(--pc-overlay-bg) !important;
  border: 1px solid var(--pc-halo) !important;
  box-shadow: var(--pc-overlay-shadow) !important;
}

/* Delicate 2px rainbow prism crown across the top edge of every overlay modal */
:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] > div::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  z-index: 25;
  background: var(--pc-prism-grad);
  opacity: 0.78;
  pointer-events: none;
}

/* Settings left sidebar rail: tinted translucent sky-lavender wash like AGY V16 */
:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] aside {
  background: var(--pc-overlay-sidebar) !important;
  border-right: 1px solid var(--pc-hair) !important;
}

/* Settings nav item hover */
:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] aside button:hover:not(.bg-\\(--ui-bg-tertiary\\)) {
  background: var(--pc-soft-hv) !important;
}

/* Settings active nav item: pastel rainbow crystal glass + 3px 6-stop vertical rainbow rail */
:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] aside button.bg-\\(--ui-bg-tertiary\\) {
  position: relative;
  background: var(--pc-nav-on) !important;
  border-color: var(--pc-halo) !important;
  font-weight: 500;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.34),
    0 2px 10px -4px rgba(92, 146, 232, 0.24) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] aside button.bg-\\(--ui-bg-tertiary\\)::before {
  content: '';
  position: absolute;
  left: 3px;
  top: 18%;
  bottom: 18%;
  width: 3px;
  border-radius: 999px;
  background: var(--pc-vertical-prism);
  pointer-events: none;
}

:root[data-hermes-theme="${THEME_ID}"] [data-overlay-surface] aside button.bg-\\(--chrome-action-hover\\).font-medium {
  position: relative;
  background: var(--pc-soft-hv) !important;
  box-shadow: inset 0 0 0 1px var(--pc-hair) !important;
}

/* Active selectable cards in Settings (Appearance themes, Pets, Providers) — AGY "软件工程" card twin */
:root[data-hermes-theme="${THEME_ID}"] [class*="border-primary"][class*="bg-primary/"] {
  background: var(--pc-card-active-bg) !important;
  border-color: var(--pc-halo) !important;
  box-shadow:
    0 0 0 1px rgba(110, 159, 238, 0.22),
    0 6px 20px -8px rgba(110, 159, 238, 0.26),
    inset 0 1px 0 rgba(255, 255, 255, 0.42) !important;
}

:root[data-hermes-theme="${THEME_ID}"].dark [class*="border-primary"][class*="bg-primary/"] {
  box-shadow:
    0 0 0 1px rgba(147, 212, 235, 0.24),
    0 6px 22px -8px rgba(110, 159, 238, 0.32),
    inset 0 1px 0 rgba(255, 255, 255, 0.12) !important;
}

/* ── 11. Native Blue Controls -> Full Prism Catgirl Rainbow & Crystal Suite ── */

/* Switches (自动发现代码仓库 / 持久化 Shell / Skills & Tools toggles) */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="switch"],
:root[data-hermes-theme="${THEME_ID}"] button[role="switch"] {
  background-color: var(--pc-switch-off-bg) !important;
  border-color: var(--pc-switch-off-border) !important;
  transition: background 180ms ease, box-shadow 180ms ease, border-color 180ms ease, filter 160ms ease !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="switch"][data-state="checked"],
:root[data-hermes-theme="${THEME_ID}"] button[role="switch"][aria-checked="true"] {
  background-color: transparent !important;
  background-image: var(--pc-prism-grad) !important;
  border-color: transparent !important;
  box-shadow:
    0 2px 10px -2px rgba(96, 152, 238, 0.46),
    0 1px 6px -2px rgba(214, 146, 224, 0.34),
    inset 0 1px 0 rgba(255, 255, 255, 0.34) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="switch"][data-state="checked"]:hover:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] button[role="switch"][aria-checked="true"]:hover:not(:disabled) {
  filter: brightness(1.06) saturate(1.10);
  box-shadow:
    0 3px 14px -2px rgba(96, 152, 238, 0.54),
    0 2px 8px -2px rgba(214, 146, 224, 0.42),
    inset 0 1px 0 rgba(255, 255, 255, 0.44) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="switch-thumb"] {
  background-color: #ffffff !important;
  box-shadow: 0 1px 3px rgba(28, 36, 82, 0.24) !important;
}

/* Checkboxes */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="checkbox"][data-state="checked"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="checkbox"][data-state="indeterminate"],
:root[data-hermes-theme="${THEME_ID}"] button[role="checkbox"][aria-checked="true"],
:root[data-hermes-theme="${THEME_ID}"] button[role="checkbox"][aria-checked="mixed"] {
  background-color: transparent !important;
  background-image: var(--pc-cta-grad) !important;
  border-color: transparent !important;
  color: #ffffff !important;
  box-shadow: 0 2px 8px -2px rgba(96, 152, 238, 0.44) !important;
}

/* Segmented Controls & Radix Tabs (AGY "立即发送 / Enter" crystal pill twin!) */
:root[data-hermes-theme="${THEME_ID}"] div.inline-grid.bg-\\(--ui-bg-tertiary\\),
:root[data-hermes-theme="${THEME_ID}"] [data-slot="tabs-list"] {
  background: var(--pc-seg-track) !important;
  border: 1px solid var(--pc-hair) !important;
  border-radius: 7px !important;
}

:root[data-hermes-theme="${THEME_ID}"] div.inline-grid.bg-\\(--ui-bg-tertiary\\):not([data-native-motion="segmented"]) > button[aria-pressed="true"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="segmented-pill"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="tabs-trigger"][data-state="active"] {
  background: var(--pc-hero-pill) !important;
  color: #242152 !important;
  border: 1px solid var(--pc-halo) !important;
  border-radius: 5px !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.44),
    0 2px 8px -3px rgba(92, 146, 232, 0.26) !important;
}

:root[data-hermes-theme="${THEME_ID}"].dark div.inline-grid.bg-\\(--ui-bg-tertiary\\):not([data-native-motion="segmented"]) > button[aria-pressed="true"],
:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="segmented-pill"],
:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="tabs-trigger"][data-state="active"] {
  color: #F6FAFF !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.16),
    0 2px 10px -3px rgba(16, 24, 64, 0.44) !important;
}

/* TextTab active underline -> prismatic rainbow bar */
:root[data-hermes-theme="${THEME_ID}"] button.group\\/text-tab[data-active="true"] {
  position: relative;
}

:root[data-hermes-theme="${THEME_ID}"] button.group\\/text-tab[data-active="true"]::after {
  content: '';
  position: absolute;
  left: 4px;
  right: 4px;
  bottom: 1px;
  height: 2px;
  border-radius: 999px;
  background: var(--pc-prism-grad);
  pointer-events: none;
}

:root[data-hermes-theme="${THEME_ID}"] button.group\\/text-tab[data-active="true"] > span {
  text-decoration: none !important;
}

/* Progress bars (non-destructive primary fill -> 6-stop rainbow) */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="progress"] {
  background: var(--pc-seg-track) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="progress"] > div.bg-primary {
  background-color: transparent !important;
  background-image: var(--pc-prism-grad) !important;
}

/* Primary-tinted Badges -> soft pastel prism pills */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="badge"].bg-primary\\/10 {
  background: var(--pc-nav-on) !important;
  border: 1px solid var(--pc-hair) !important;
}

/* Form Inputs, Textareas & Select Triggers -> crisp silk-glass + prism focus halo */
:root[data-hermes-theme="${THEME_ID}"] .desktop-input-chrome {
  background: var(--pc-input-bg) !important;
  border-color: var(--pc-input-border) !important;
  border-radius: 6px !important;
  transition: border-color 180ms ease, box-shadow 180ms ease, background-color 180ms ease !important;
}

:root[data-hermes-theme="${THEME_ID}"] .desktop-input-chrome:hover {
  border-color: var(--pc-halo) !important;
}

:root[data-hermes-theme="${THEME_ID}"] .desktop-input-chrome:focus,
:root[data-hermes-theme="${THEME_ID}"] .desktop-input-chrome:focus-within,
:root[data-hermes-theme="${THEME_ID}"] .desktop-input-chrome[data-state="open"] {
  border-color: var(--pc-halo) !important;
  box-shadow: 0 0 0 2.5px rgba(98, 152, 238, 0.22) !important;
}

:root[data-hermes-theme="${THEME_ID}"].dark .desktop-input-chrome:focus,
:root[data-hermes-theme="${THEME_ID}"].dark .desktop-input-chrome:focus-within,
:root[data-hermes-theme="${THEME_ID}"].dark .desktop-input-chrome[data-state="open"] {
  box-shadow: 0 0 0 2.5px rgba(147, 212, 235, 0.24) !important;
}

/* Command Palette (Ctrl+K), Session Switcher, Completion Drawer ("/" / "@" / ":") & Dropdown / Select / Context Menu Highlights */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="command"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="command-group"] [cmdk-group-heading] {
  background: transparent !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="command-input-wrapper"] {
  border-bottom-color: var(--pc-hair) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="command-item"][data-selected="true"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-completion-drawer"] button[data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] div.fixed.rounded-xl.shadow-nous .row-hover.bg-accent {
  position: relative;
  background: var(--pc-nav-on) !important;
  border-radius: 7px !important;
  box-shadow: inset 0 0 0 1px var(--pc-halo) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="command-item"][data-selected="true"]::before,
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-completion-drawer"] button[data-highlighted]::before,
:root[data-hermes-theme="${THEME_ID}"] div.fixed.rounded-xl.shadow-nous .row-hover.bg-accent::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 20%;
  bottom: 20%;
  width: 2.5px;
  border-radius: 999px;
  background: var(--pc-vertical-prism);
  pointer-events: none;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-completion-drawer"] button:hover:not([data-highlighted]) {
  background: var(--pc-soft-hv) !important;
  border-radius: 7px !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="select-item"][data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-item"]:not([data-variant="destructive"])[data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-checkbox-item"][data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-radio-item"][data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-sub-trigger"][data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="dropdown-menu-sub-trigger"][data-state="open"],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-item"]:not([data-variant="destructive"])[data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-checkbox-item"][data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-sub-trigger"][data-highlighted],
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-menu-sub-trigger"][data-state="open"] {
  background: var(--pc-nav-on) !important;
  border-radius: 6px;
  box-shadow: inset 0 0 0 1px var(--pc-hair);
}

/* ── 12. Terminal / Code Execution Pane (TERMINAL) & PaneTab Rainbow Chrome ── */

/* Soft sheer-crystal backdrop inside the terminal slot so it harmonizes with the file tree below */
:root[data-hermes-theme="${THEME_ID}"] [data-terminal-slot] {
  background: var(--pc-terminal-veil) !important;
}

/* Lossless GPU blend: Light pure-white canvas -> multiply (100% aurora see-through + razor-sharp ink);
   Dark pure-black canvas -> screen (100% dark-aurora see-through + luminous starlight ANSI text)! */
:root[data-hermes-theme="${THEME_ID}"] [data-persistent-terminal] {
  background: transparent !important;
  background-color: transparent !important;
  mix-blend-mode: multiply !important;
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-persistent-terminal] {
  mix-blend-mode: screen !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-terminal],
:root[data-hermes-theme="${THEME_ID}"] [data-terminal] .xterm,
:root[data-hermes-theme="${THEME_ID}"] [data-terminal] .xterm-viewport,
:root[data-hermes-theme="${THEME_ID}"] [data-terminal] .xterm-screen {
  background: transparent !important;
  background-color: transparent !important;
}

/* Active PaneTab ("TERMINAL" / preview file tabs): replace solid blue underline with 6-stop rainbow rail */
:root[data-hermes-theme="${THEME_ID}"] .group\\/tab[data-active="true"]:not([data-vertical]) {
  box-shadow: none !important;
  background: var(--pc-soft-hv) !important;
}

:root[data-hermes-theme="${THEME_ID}"] .group\\/tab[data-active="true"]:not([data-vertical])::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: var(--pc-prism-grad);
  pointer-events: none;
}

/* Right-edge TerminalRail strip: transparent glass + rainbow active indicator + crystal tab pill */
:root[data-hermes-theme="${THEME_ID}"] [data-suppress-pane-reveal] {
  background: transparent !important;
  border-left-color: var(--pc-hair) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-suppress-pane-reveal] li > span[aria-hidden="true"] {
  width: 2.5px !important;
  border-radius: 999px !important;
  background: var(--pc-vertical-prism) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-suppress-pane-reveal] button[role="tab"][aria-selected="true"] {
  background: var(--pc-nav-on) !important;
  box-shadow: inset 0 0 0 1px var(--pc-halo) !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-suppress-pane-reveal] button:hover:not([aria-selected="true"]) {
  background: var(--pc-soft-hv) !important;
}

/* ── 13. Secondary Pages (Skills / Messaging / Artifacts), Search Field & Right Sidebar ── */

/* Floating sheer-crystal card for full-page views inside workspace pane (Skills / Messaging / Artifacts) */
:root[data-hermes-theme="${THEME_ID}"] [data-tree-group] section.h-full.bg-\\(--ui-chat-surface-background\\) {
  background: var(--pc-pane) !important;
  border: 1px solid var(--pc-pane-border, var(--pc-hair)) !important;
  border-radius: 12px !important;
  margin: 2px 6px 4px 2px !important;
  height: calc(100% - 6px) !important;
  width: calc(100% - 8px) !important;
  box-shadow: var(--pc-pane-shadow) !important;
}

:root[data-hermes-theme="${THEME_ID}"][data-pc-side="right"] [data-tree-group] section.h-full.bg-\\(--ui-chat-surface-background\\) {
  margin: 2px 2px 4px 6px !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-tree-group] section.h-full.bg-\\(--ui-chat-surface-background\\) div.bg-\\(--ui-chat-surface-background\\),
:root[data-hermes-theme="${THEME_ID}"] [data-tree-group] section.h-full.bg-\\(--ui-chat-surface-background\\) footer.bg-\\(--ui-chat-surface-background\\) {
  background: transparent !important;
  background-color: transparent !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-tree-group] section.h-full.bg-\\(--ui-chat-surface-background\\) section.bg-\\(--ui-chat-surface-background\\) {
  background: var(--pc-input-bg) !important;
  border-top-color: var(--pc-hair) !important;
}

/* Left sidebar "搜索会话..." readability lift (native opacity-30 is too faint over sky aurora) */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar"] .opacity-30 {
  opacity: 0.72 !important;
  transition: opacity 150ms ease, border-color 150ms ease !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar"] .opacity-30:hover {
  opacity: 0.90 !important;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar"] .opacity-30:focus-within {
  opacity: 1 !important;
  border-bottom-color: var(--pc-halo) !important;
}

/* Right sidebar file explorer hairline softening */
:root[data-hermes-theme="${THEME_ID}"] aside.border-\\(--ui-stroke-secondary\\) {
  border-color: var(--pc-hair) !important;
}

@media (prefers-reduced-motion: reduce) {
  :root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]::after,
  :root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_intro"] .fit-text > :not([aria-hidden]) > * {
    animation: none !important;
  }
}
`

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
  el.textContent = PRISM_CATGIRL_CSS

  return () => {
    const existing = document.getElementById(STYLE_ID)
    if (existing) {
      existing.remove()
    }
  }
}

function syncBootCache() {
  if (typeof window === 'undefined') {
    return
  }

  try {
    const raw = window.localStorage.getItem(USER_THEMES_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    const next = { ...record, [THEME_ID]: PRISM_CATGIRL_THEME }
    window.localStorage.setItem(USER_THEMES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Best-effort cache sync.
  }
}

function applyShimmerAttr(enabled) {
  if (typeof document === 'undefined') {
    return
  }

  if (enabled) {
    document.documentElement.removeAttribute('data-pc-shimmer')
  } else {
    document.documentElement.setAttribute('data-pc-shimmer', 'off')
  }
}

function applyIntensityAttr(intensity) {
  if (typeof document === 'undefined') {
    return
  }

  const normalized = INTENSITIES.includes(intensity) ? intensity : 'standard'
  if (normalized === 'standard') {
    document.documentElement.removeAttribute('data-pc-intensity')
  } else {
    document.documentElement.setAttribute('data-pc-intensity', normalized)
  }
}

function applyMenuIntensityAttr(menuIntensity) {
  if (typeof document === 'undefined') {
    return
  }

  const normalized = MENU_INTENSITIES.includes(menuIntensity) ? menuIntensity : 'follow'
  if (normalized === 'follow') {
    document.documentElement.removeAttribute('data-pc-menu-intensity')
  } else {
    document.documentElement.setAttribute('data-pc-menu-intensity', normalized)
  }
}

/** Detect whether Hermes's session sidebar is currently docked on the right side. */
function detectSidebarSide() {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return 'left'
  }

  try {
    const sb =
      document.querySelector('[data-slot="sidebar"]') ||
      document.querySelector('[data-slot="sidebar-inner"]')
    if (!sb) {
      return 'left'
    }
    const r = sb.getBoundingClientRect()
    if (r.width > 40) {
      return r.left > (window.innerWidth || 1200) * 0.45 ? 'right' : 'left'
    }
    return sb.classList && sb.classList.contains('border-l') ? 'right' : 'left'
  } catch {
    return 'left'
  }
}

function applySideAttr(mode) {
  if (typeof document === 'undefined') {
    return
  }

  const resolved = mode === 'right' ? 'right' : mode === 'left' ? 'left' : detectSidebarSide()
  const root = document.documentElement
  if (resolved === 'right') {
    if (root.getAttribute('data-pc-side') !== 'right') {
      root.setAttribute('data-pc-side', 'right')
    }
  } else if (root.hasAttribute('data-pc-side')) {
    root.removeAttribute('data-pc-side')
  }
}

export default {
  id: THEME_ID,
  name: '虹彩星猫 (Prism Catgirl)',
  register(ctx) {
    syncBootCache()
    const removeStyle = injectStyle()
    ctx.onDispose(removeStyle)

    const shimmerOn = ctx.storage.get(SHIMMER_STORAGE_KEY, true)
    applyShimmerAttr(Boolean(shimmerOn))

    const savedIntensity = ctx.storage.get(INTENSITY_STORAGE_KEY, 'standard')
    applyIntensityAttr(savedIntensity)

    const savedMenuIntensity = ctx.storage.get(MENU_INTENSITY_STORAGE_KEY, 'follow')
    applyMenuIntensityAttr(savedMenuIntensity)

    const syncSide = () => {
      const mode = ctx.storage.get(SIDE_MODE_STORAGE_KEY, 'auto')
      applySideAttr(mode)
    }
    syncSide()

    // Lightweight auto-sync when sidebar is flipped (⇄ button) or window resizes
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      let rafId = 0
      const scheduleSync = () => {
        if (ctx.storage.get(SIDE_MODE_STORAGE_KEY, 'auto') !== 'auto') return
        if (rafId) return
        rafId = window.requestAnimationFrame(() => {
          rafId = 0
          syncSide()
        })
      }
      const t1 = window.setTimeout(syncSide, 250)
      const t2 = window.setTimeout(syncSide, 1200)
      const onClick = () => {
        scheduleSync()
        window.setTimeout(scheduleSync, 120)
      }
      window.addEventListener('resize', scheduleSync, { passive: true })
      document.addEventListener('click', onClick, { passive: true, capture: true })

      ctx.onDispose(() => {
        window.clearTimeout(t1)
        window.clearTimeout(t2)
        if (rafId) window.cancelAnimationFrame(rafId)
        window.removeEventListener('resize', scheduleSync)
        document.removeEventListener('click', onClick, { capture: true })
      })
    }

    ctx.onDispose(() => {
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-pc-shimmer')
        document.documentElement.removeAttribute('data-pc-intensity')
        document.documentElement.removeAttribute('data-pc-menu-intensity')
        document.documentElement.removeAttribute('data-pc-side')
      }
    })

    // 1. Register as a first-class DesktopTheme (Appearance / Cmd+K / /skin)
    ctx.register({
      id: 'theme',
      area: THEMES_AREA,
      data: PRISM_CATGIRL_THEME
    })

    // 2. Command Palette: Side layout mode (Auto / Right Sidebar / Left Sidebar)
    ctx.register({
      id: 'cycle-side-mode',
      area: PALETTE_AREA,
      data: {
        id: 'prism-catgirl-cycle-side-mode',
        label: '虹彩星猫: 切换侧栏方向适配（自动 / 右侧栏 / 左侧栏）',
        icon: icons.Palette,
        keywords: ['prism', 'catgirl', '虹彩星猫', 'side', 'flip', 'right', 'left', '右侧栏', '左侧栏', '翻转', '方向'],
        detail: () => {
          const cur = ctx.storage.get(SIDE_MODE_STORAGE_KEY, 'auto')
          return SIDE_MODE_LABELS[cur] || SIDE_MODE_LABELS.auto
        },
        detailVariant: 'state',
        keepOpen: true,
        run: () => {
          const cur = ctx.storage.get(SIDE_MODE_STORAGE_KEY, 'auto')
          const idx = SIDE_MODES.indexOf(cur)
          const next = SIDE_MODES[(idx + 1) % SIDE_MODES.length]
          ctx.storage.set(SIDE_MODE_STORAGE_KEY, next)
          applySideAttr(next)
          host.notify({
            kind: 'info',
            message: `虹彩星猫侧栏适配已切换为：${SIDE_MODE_LABELS[next]}`
          })
        }
      }
    })

    // 3. Command Palette intensity cycler: Subtle -> Standard -> Vivid
    ctx.register({
      id: 'cycle-intensity',
      area: PALETTE_AREA,
      data: {
        id: 'prism-catgirl-cycle-intensity',
        label: '虹彩星猫: 切换炫彩渐变背景浓度',
        icon: icons.Palette,
        keywords: ['prism', 'catgirl', '虹彩星猫', '猫娘', 'theme', 'gradient', 'intensity', '炫彩', '渐变', '浓度'],
        detail: () => {
          const cur = ctx.storage.get(INTENSITY_STORAGE_KEY, 'standard')
          return INTENSITY_LABELS[cur] || INTENSITY_LABELS.standard
        },
        detailVariant: 'state',
        keepOpen: true,
        run: () => {
          const cur = ctx.storage.get(INTENSITY_STORAGE_KEY, 'standard')
          const idx = INTENSITIES.indexOf(cur)
          const next = INTENSITIES[(idx + 1) % INTENSITIES.length]
          ctx.storage.set(INTENSITY_STORAGE_KEY, next)
          applyIntensityAttr(next)
          host.notify({
            kind: 'info',
            message: `虹彩星猫背景浓度已切换为：${INTENSITY_LABELS[next]}`
          })
        }
      }
    })

    // 4. Command Palette menu/popover intensity cycler: Follow -> Subtle -> Standard -> Vivid
    ctx.register({
      id: 'cycle-menu-intensity',
      area: PALETTE_AREA,
      data: {
        id: 'prism-catgirl-cycle-menu-intensity',
        label: '虹彩星猫: 切换右键/浮层菜单炫彩浓度（跟随 / 微彩 / 标准 / 浓郁）',
        icon: icons.Palette,
        keywords: ['prism', 'catgirl', '虹彩星猫', 'menu', 'popover', 'context', '右键', '菜单', '浮层', '浓度'],
        detail: () => {
          const cur = ctx.storage.get(MENU_INTENSITY_STORAGE_KEY, 'follow')
          return MENU_INTENSITY_LABELS[cur] || MENU_INTENSITY_LABELS.follow
        },
        detailVariant: 'state',
        keepOpen: true,
        run: () => {
          const cur = ctx.storage.get(MENU_INTENSITY_STORAGE_KEY, 'follow')
          const idx = MENU_INTENSITIES.indexOf(cur)
          const next = MENU_INTENSITIES[(idx + 1) % MENU_INTENSITIES.length]
          ctx.storage.set(MENU_INTENSITY_STORAGE_KEY, next)
          applyMenuIntensityAttr(next)
          host.notify({
            kind: 'info',
            message: `虹彩星猫菜单浓度已切换为：${MENU_INTENSITY_LABELS[next]}`
          })
        }
      }
    })

    // 5. Command Palette toggle for rainbow border & wordmark shimmer
    ctx.register({
      id: 'toggle-shimmer',
      area: PALETTE_AREA,
      data: {
        id: 'prism-catgirl-toggle-shimmer',
        label: '虹彩星猫: 切换炫彩边框流光动画',
        icon: icons.Palette,
        keywords: ['prism', 'catgirl', '虹彩星猫', 'shimmer', '流光', '动画'],
        detail: () => (ctx.storage.get(SHIMMER_STORAGE_KEY, true) ? 'on' : 'off'),
        detailVariant: 'state',
        keepOpen: true,
        run: () => {
          const next = !ctx.storage.get(SHIMMER_STORAGE_KEY, true)
          ctx.storage.set(SHIMMER_STORAGE_KEY, next)
          applyShimmerAttr(next)
          host.notify({
            kind: 'info',
            message: next ? '虹彩星猫边框流光已开启' : '虹彩星猫边框流光已切为静态炫彩'
          })
        }
      }
    })
  }
}
