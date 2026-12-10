/**
 * Gemini Prism — Gemini-chan Iridescent Gradient Theme for Hermes Desktop
 *
 * Palette extracted from Gemini-chan character sheet:
 *   - Outfit base: Starlight snow-white silk (#F8FAFF / #FFFFFF) & royal sapphire ribbons (#1D2554 / #2B3B8C)
 *   - Hair & fox-tail prism spectrum:
 *       Sky Cobalt (#4285F4) -> Crystal Aqua (#38D9F5) -> Starlight Lemon (#FFE169)
 *       -> Sakura Pink (#FF78C4) -> Periwinkle Lilac (#9B7BFF)
 *   - Eyes & star accents: Coral Rose (#FF5C8D) & Champagne Gold (#F4C77B)
 *
 * Ships both Light (Starlight Prism) and Dark (Midnight Aurora Prism) modes,
 * hot-reloads via `<HERMES_HOME>/desktop-plugins/gemini-prism/plugin.js`,
 * and scopes all iridescent gradient CSS strictly to `[data-hermes-theme="gemini-prism"]`.
 */

import { host, icons, PALETTE_AREA, THEMES_AREA } from '@hermes/plugin-sdk'

const THEME_ID = 'gemini-prism'
const STYLE_ID = 'hermes-theme-gemini-prism-css'
const USER_THEMES_STORAGE_KEY = 'hermes-desktop-user-themes-v1'
const SHIMMER_STORAGE_KEY = 'shimmer-enabled'

const SYSTEM_SANS =
  '"Segoe WPC", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", emoji'
const SYSTEM_MONO =
  '"JetBrains Mono", Menlo, Monaco, "SF Mono", "Courier Prime", monospace, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", emoji'

/** @type {import('@hermes/plugin-sdk').Contribution['data']} */
const GEMINI_PRISM_THEME = {
  name: THEME_ID,
  label: 'Gemini Prism',
  description: 'Gemini 娘星光虹彩渐变 — 天蓝·冰青·柠黄·樱粉·紫罗兰',
  colors: {
    // Starlight Prism (Light): snowy silk outfit + royal sapphire ink + soft prism tints
    background: '#F8FAFF',
    foreground: '#1C2350',
    card: '#FFFFFF',
    cardForeground: '#1C2350',
    muted: '#EFF3FF',
    mutedForeground: '#5B679B',
    popover: '#FFFFFF',
    popoverForeground: '#1C2350',
    primary: '#2A69F2',
    primaryForeground: '#FFFFFF',
    secondary: '#EDF2FF',
    secondaryForeground: '#263578',
    accent: '#F6EDFF',
    accentForeground: '#242E6B',
    border: '#D5E0FA',
    input: '#C9D6F7',
    ring: '#4C82FF',
    midground: '#3672F5',
    midgroundForeground: '#FFFFFF',
    composerRing: '#7E6BFF',
    destructive: '#E6457A',
    destructiveForeground: '#FFFFFF',
    sidebarBackground: '#F2F5FF',
    sidebarBorder: '#DCE4FA',
    userBubble: '#F7F9FF',
    userBubbleBorder: '#CBD8FF'
  },
  darkColors: {
    // Midnight Aurora Prism (Dark): royal sapphire ribbon night + glowing pastel prism hair/tail
    background: '#0C1028',
    foreground: '#EEF3FF',
    card: '#13193D',
    cardForeground: '#EEF3FF',
    muted: '#1A2250',
    mutedForeground: '#99A8DC',
    popover: '#161D46',
    popoverForeground: '#EEF3FF',
    primary: '#6FB2FF',
    primaryForeground: '#0B1028',
    secondary: '#1F295E',
    secondaryForeground: '#DCE6FF',
    accent: '#2B245B',
    accentForeground: '#F5F0FF',
    border: '#2B3773',
    input: '#253169',
    ring: '#7BB8FF',
    midground: '#6BA8FF',
    midgroundForeground: '#0B1028',
    composerRing: '#B288FF',
    destructive: '#FF6394',
    destructiveForeground: '#1A0710',
    sidebarBackground: '#090D21',
    sidebarBorder: '#212C5E',
    userBubble: '#151E49',
    userBubbleBorder: '#3B4E9C'
  },
  typography: {
    fontSans: SYSTEM_SANS,
    fontMono: SYSTEM_MONO
  },
  terminal: {
    foreground: '#1C2350',
    cursor: '#4285F4',
    selectionBackground: 'rgba(139, 124, 246, 0.24)',
    black: '#1C2350',
    red: '#E6457A',
    green: '#169C84',
    yellow: '#C98A16',
    blue: '#3474F0',
    magenta: '#C84BC4',
    cyan: '#0FA6C9',
    white: '#DDE4F7',
    brightBlack: '#6673A8',
    brightRed: '#FF6698',
    brightGreen: '#2AC2A6',
    brightYellow: '#E8AD25',
    brightBlue: '#5B98FF',
    brightMagenta: '#E673DA',
    brightCyan: '#35C8E8',
    brightWhite: '#FFFFFF'
  },
  darkTerminal: {
    foreground: '#EEF3FF',
    cursor: '#5CE1FF',
    selectionBackground: 'rgba(167, 139, 250, 0.34)',
    black: '#161D46',
    red: '#FF6696',
    green: '#4CE3B7',
    yellow: '#FFE169',
    blue: '#5CA4FF',
    magenta: '#FF85D0',
    cyan: '#4CE4FF',
    white: '#DCE6FF',
    brightBlack: '#6B7BB8',
    brightRed: '#FF8AB0',
    brightGreen: '#7AF2CE',
    brightYellow: '#FFF099',
    brightBlue: '#8CC0FF',
    brightMagenta: '#FFA8DF',
    brightCyan: '#82EEFF',
    brightWhite: '#FFFFFF'
  }
}

const PRISM_CSS = `
/* ==========================================================================
   Gemini Prism — Iridescent Starlight & Aurora Gradient Skin
   Strictly scoped to :root[data-hermes-theme="gemini-prism"]
   ========================================================================== */

@keyframes gp-prism-flow {
  0% {
    background-position: 0% 50%;
  }
  50% {
    background-position: 100% 50%;
  }
  100% {
    background-position: 0% 50%;
  }
}

:root[data-hermes-theme="${THEME_ID}"] {
  /* Core Gemini-chan hair & tail spectrum */
  --gp-blue: #4285f4;
  --gp-aqua: #38d9f5;
  --gp-lemon: #ffe169;
  --gp-pink: #ff78c4;
  --gp-lilac: #9b7bff;
  --gp-coral: #ff5c8d;
  --gp-gold: #f4c77b;

  /* Full rainbow spectrum gradient (top-to-tip of hair & fox tail) */
  --gp-prism-grad: linear-gradient(
    112deg,
    #4285f4 0%,
    #38d9f5 25%,
    #ffe169 49%,
    #ff78c4 74%,
    #9b7bff 100%
  );
  /* Seamless looping spectrum for animated borders */
  --gp-prism-loop: linear-gradient(
    115deg,
    #4285f4 0%,
    #38d9f5 16%,
    #ffe169 32%,
    #ff78c4 48%,
    #9b7bff 64%,
    #4285f4 80%,
    #38d9f5 100%
  );
  /* Deeper legible spectrum for gradient headings on light canvas */
  --gp-heading-grad: linear-gradient(
    102deg,
    #2557d6 0%,
    #198ec2 34%,
    #9d4edd 68%,
    #e0488e 100%
  );
  /* High-contrast CTA spectrum (buttons / send) */
  --gp-cta-grad: linear-gradient(
    115deg,
    #3574f6 0%,
    #2ab7e8 34%,
    #9366ff 70%,
    #f062b4 100%
  );
  --gp-vertical-prism: linear-gradient(
    180deg,
    #4285f4 0%,
    #38d9f5 28%,
    #ffe169 52%,
    #ff78c4 76%,
    #9b7bff 100%
  );
  --gp-shimmer-anim: gp-prism-flow 7.5s ease-in-out infinite;

  /* Override Hermes semantic accents with Gemini-chan DNA */
  --ui-blue: #3b7bff;
  --ui-cyan: #1ea8cf;
  --ui-purple: #8e6eff;
  --ui-yellow: #d99b1e;
  --ui-orange: #f07b6c;
  --ui-red: #e6457a;
  --ui-green: #169c84;

  --ui-selection-background: linear-gradient(
    90deg,
    rgba(66, 133, 244, 0.24),
    rgba(255, 120, 196, 0.24)
  );
  --ui-selection-solid: rgba(124, 138, 255, 0.24);
  --ui-inline-code-background: color-mix(in srgb, #6d8bff 10%, rgba(255, 120, 196, 0.05));
  --ui-inline-code-foreground: #283680;
  --warm-glow: rgba(255, 120, 196, 0.24);

  /* Legendary memory-write glow aligned to her star pendants */
  --tool-memory-legendary-from: #38a8f5;
  --tool-memory-legendary-mid: #e65eb3;
  --tool-memory-legendary-to: #8b5cf6;
  --tool-memory-legendary-glow: rgba(155, 123, 255, 0.35);
}

:root[data-hermes-theme="${THEME_ID}"].dark {
  --gp-heading-grad: linear-gradient(
    102deg,
    #70b7ff 0%,
    #5ce4ff 32%,
    #ffe680 58%,
    #ff8ed1 82%,
    #c2a6ff 100%
  );
  --gp-cta-grad: linear-gradient(
    115deg,
    #488dff 0%,
    #30c8eb 32%,
    #9c73ff 68%,
    #ff70be 100%
  );

  --ui-blue: #6fb2ff;
  --ui-cyan: #4ce4ff;
  --ui-purple: #b89cff;
  --ui-yellow: #ffe169;
  --ui-orange: #ff9c7a;
  --ui-red: #ff6394;
  --ui-green: #4ce3b7;

  --ui-selection-solid: rgba(145, 130, 255, 0.34);
  --ui-inline-code-background: rgba(111, 178, 255, 0.14);
  --ui-inline-code-foreground: #d4e4ff;
  --warm-glow: rgba(167, 139, 250, 0.3);
}

/* Optional shimmer-off switch via Ctrl+K command */
:root[data-hermes-theme="${THEME_ID}"][data-gp-shimmer="off"] {
  --gp-shimmer-anim: none;
}

/* ── Selection highlight ─────────────────────────────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] *::selection {
  background: var(--ui-selection-solid);
}

/* ── 1. Ambient Starlight / Aurora Canvas (keeps center reading pure!) ──── */
:root[data-hermes-theme="${THEME_ID}"] body,
:root[data-hermes-theme="${THEME_ID}"] [data-chat-surface] {
  background-color: var(--ui-chat-surface-background);
  background-image:
    radial-gradient(52% 42% at 6% 4%, rgba(66, 133, 244, 0.13) 0%, transparent 66%),
    radial-gradient(46% 38% at 94% 8%, rgba(56, 217, 245, 0.11) 0%, transparent 64%),
    radial-gradient(42% 36% at 88% 92%, rgba(255, 120, 196, 0.12) 0%, transparent 66%),
    radial-gradient(44% 36% at 14% 94%, rgba(155, 123, 255, 0.11) 0%, transparent 66%),
    radial-gradient(36% 28% at 54% 96%, rgba(255, 225, 105, 0.10) 0%, transparent 64%);
  background-attachment: fixed;
}

:root[data-hermes-theme="${THEME_ID}"].dark body,
:root[data-hermes-theme="${THEME_ID}"].dark [data-chat-surface] {
  background-color: #0c1028;
  background-image:
    radial-gradient(52% 44% at 6% 4%, rgba(66, 133, 244, 0.22) 0%, transparent 68%),
    radial-gradient(44% 38% at 94% 6%, rgba(56, 217, 245, 0.16) 0%, transparent 64%),
    radial-gradient(48% 40% at 90% 94%, rgba(255, 120, 196, 0.19) 0%, transparent 68%),
    radial-gradient(46% 38% at 12% 94%, rgba(155, 123, 255, 0.20) 0%, transparent 68%),
    radial-gradient(34% 24% at 52% 98%, rgba(255, 225, 105, 0.08) 0%, transparent 62%);
  background-attachment: fixed;
}

/* ── 2. Sidebar Silk Aurora & Active Session Prism Rail ─────────────────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="sidebar-inner"] {
  background-color: var(--ui-sidebar-surface-background);
  background-image:
    linear-gradient(
      175deg,
      rgba(66, 133, 244, 0.08) 0%,
      rgba(56, 217, 245, 0.04) 28%,
      rgba(255, 225, 105, 0.03) 54%,
      rgba(255, 120, 196, 0.07) 80%,
      rgba(155, 123, 255, 0.08) 100%
    );
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="sidebar-inner"] {
  background-image:
    linear-gradient(
      175deg,
      rgba(66, 133, 244, 0.14) 0%,
      rgba(56, 217, 245, 0.06) 30%,
      rgba(155, 123, 255, 0.10) 68%,
      rgba(255, 120, 196, 0.11) 100%
    );
}

/* Active session row in sidebar: dreamy pastel prism pill + rainbow rail */
:root[data-hermes-theme="${THEME_ID}"] .row-hover.bg-\\(--ui-row-active-background\\),
:root[data-hermes-theme="${THEME_ID}"] [data-sidebar="menu-button"][data-active="true"] {
  position: relative;
  background-image: linear-gradient(
    96deg,
    rgba(66, 133, 244, 0.15) 0%,
    rgba(56, 217, 245, 0.11) 34%,
    rgba(255, 120, 196, 0.12) 72%,
    rgba(155, 123, 255, 0.15) 100%
  ) !important;
  box-shadow: inset 0 0 0 1px rgba(120, 138, 255, 0.22);
}

:root[data-hermes-theme="${THEME_ID}"] .row-hover.bg-\\(--ui-row-active-background\\)::before,
:root[data-hermes-theme="${THEME_ID}"] [data-sidebar="menu-button"][data-active="true"]::before {
  content: '';
  position: absolute;
  left: 0;
  top: 4px;
  bottom: 4px;
  width: 2.5px;
  border-radius: 999px;
  background: var(--gp-vertical-prism);
  pointer-events: none;
}

:root[data-hermes-theme="${THEME_ID}"].dark .row-hover.bg-\\(--ui-row-active-background\\),
:root[data-hermes-theme="${THEME_ID}"].dark [data-sidebar="menu-button"][data-active="true"] {
  background-image: linear-gradient(
    96deg,
    rgba(66, 133, 244, 0.24) 0%,
    rgba(56, 217, 245, 0.14) 36%,
    rgba(255, 120, 196, 0.17) 72%,
    rgba(155, 123, 255, 0.24) 100%
  ) !important;
  box-shadow: inset 0 0 0 1px rgba(130, 168, 255, 0.28);
}

/* ── 3. Sticky User Bubble Wrapper (opaque!) & Iridescent User Bubble ──── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_user-message-root"] {
  /* Keep sticky header mask opaque so scrolled media/code never bleeds through */
  background-color: #f8faff;
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="aui_user-message-root"] {
  background-color: #0c1028;
}

:root[data-hermes-theme="${THEME_ID}"] .composer-human-message {
  position: relative;
  border: 1.25px solid transparent !important;
  background:
    linear-gradient(
      118deg,
      rgba(255, 255, 255, 0.96) 0%,
      rgba(243, 248, 255, 0.96) 46%,
      rgba(255, 244, 252, 0.95) 100%
    ) padding-box,
    var(--gp-prism-grad) border-box !important;
  box-shadow:
    0 2px 12px -4px rgba(66, 133, 244, 0.16),
    0 1px 6px -2px rgba(255, 120, 196, 0.14);
  transition: box-shadow 180ms ease;
}

:root[data-hermes-theme="${THEME_ID}"] .composer-human-message:hover {
  box-shadow:
    0 4px 16px -4px rgba(66, 133, 244, 0.24),
    0 2px 10px -2px rgba(255, 120, 196, 0.22);
}

:root[data-hermes-theme="${THEME_ID}"].dark .composer-human-message {
  border: 1.25px solid transparent !important;
  background:
    linear-gradient(
      118deg,
      rgba(21, 30, 74, 0.96) 0%,
      rgba(24, 29, 72, 0.96) 52%,
      rgba(42, 27, 74, 0.95) 100%
    ) padding-box,
    var(--gp-prism-grad) border-box !important;
  box-shadow:
    0 4px 16px -4px rgba(66, 133, 244, 0.28),
    0 2px 10px -2px rgba(255, 120, 196, 0.20);
}

:root[data-hermes-theme="${THEME_ID}"].dark .composer-human-message:hover {
  box-shadow:
    0 6px 20px -4px rgba(56, 217, 245, 0.34),
    0 3px 12px -2px rgba(255, 120, 196, 0.28);
}

/* ── 4. Living Iridescent Composer Input Surface ────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"] {
  border-color: transparent !important;
  box-shadow:
    0 6px 24px -10px rgba(66, 133, 244, 0.22),
    0 4px 18px -10px rgba(255, 120, 196, 0.20),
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
  background: var(--gp-prism-loop);
  background-size: 280% 280%;
  background-position: 18% 50%;
  opacity: 0.76;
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
  animation: var(--gp-shimmer-anim);
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]:focus-within {
  box-shadow:
    0 0 0 3px rgba(92, 141, 255, 0.14),
    -8px 8px 28px -10px rgba(66, 133, 244, 0.34),
    8px 8px 28px -10px rgba(255, 120, 196, 0.30);
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="composer-surface"] {
  box-shadow:
    0 8px 28px -10px rgba(66, 133, 244, 0.34),
    0 6px 22px -10px rgba(255, 120, 196, 0.26);
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="composer-surface"]:focus-within {
  box-shadow:
    0 0 0 3px rgba(123, 184, 255, 0.18),
    -10px 8px 34px -10px rgba(56, 217, 245, 0.36),
    10px 8px 34px -10px rgba(255, 120, 196, 0.34);
}

/* ── 5. Primary Buttons & Arc Buttons (Gemini Starlight Gradient) ───────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="button"][data-variant="default"],
:root[data-hermes-theme="${THEME_ID}"] .btn-arc {
  background-image: var(--gp-cta-grad) !important;
  background-size: 200% 200%;
  background-position: 0% 50%;
  color: #ffffff !important;
  border-color: transparent !important;
  box-shadow:
    0 2px 10px -2px rgba(66, 133, 244, 0.38),
    0 1px 6px -2px rgba(240, 98, 180, 0.30);
  transition: background-position 320ms ease, filter 160ms ease, box-shadow 200ms ease;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="button"][data-variant="default"]:hover:not(:disabled),
:root[data-hermes-theme="${THEME_ID}"] .btn-arc:hover:not(:disabled) {
  background-position: 100% 50%;
  filter: brightness(1.06) saturate(1.08);
  box-shadow:
    0 4px 14px -2px rgba(66, 133, 244, 0.46),
    0 2px 10px -2px rgba(255, 120, 196, 0.40);
}

/* ── 6. Bottom Statusbar Prismatic Hairline Rail ────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="statusbar"] {
  position: relative;
  background-image: linear-gradient(
    90deg,
    rgba(66, 133, 244, 0.07) 0%,
    rgba(56, 217, 245, 0.04) 26%,
    rgba(255, 225, 105, 0.04) 52%,
    rgba(255, 120, 196, 0.06) 78%,
    rgba(155, 123, 255, 0.08) 100%
  );
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="statusbar"]::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 1.5px;
  background: var(--gp-prism-grad);
  opacity: 0.82;
  pointer-events: none;
}

/* ── 7. Markdown Headings, Blockquotes & Code Cards ─────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_assistant-message-content"] .aui-md :where(h1, h2) {
  background-image: var(--gp-heading-grad);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  width: fit-content;
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="aui_assistant-message-content"] .aui-md blockquote {
  position: relative;
  border-left: 3px solid transparent;
  border-image: var(--gp-vertical-prism) 1;
  background: linear-gradient(
    90deg,
    rgba(66, 133, 244, 0.07) 0%,
    rgba(255, 120, 196, 0.04) 100%
  );
  border-radius: 0 0.5rem 0.5rem 0;
  padding-block: 0.35rem;
  padding-inline: 0.75rem;
}

:root[data-hermes-theme="${THEME_ID}"].dark [data-slot="aui_assistant-message-content"] .aui-md blockquote {
  background: linear-gradient(
    90deg,
    rgba(66, 133, 244, 0.14) 0%,
    rgba(255, 120, 196, 0.08) 100%
  );
}

:root[data-hermes-theme="${THEME_ID}"] [data-slot="code-card"] {
  border-color: color-mix(in srgb, #6a8cff 26%, var(--dt-border)) !important;
  box-shadow: inset 0 1.5px 0 0 rgba(122, 168, 255, 0.38);
}

/* ── 8. Prismatic Scrollbars & Arc Rings ────────────────────────────────── */
:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt::-webkit-scrollbar-thumb,
:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt *:not(.scrollbar-overlay)::-webkit-scrollbar-thumb,
:root[data-hermes-theme="${THEME_ID}"] .dt-portal-scrollbar::-webkit-scrollbar-thumb {
  background: linear-gradient(
    180deg,
    rgba(66, 133, 244, 0.45) 0%,
    rgba(56, 217, 245, 0.42) 34%,
    rgba(255, 120, 196, 0.45) 70%,
    rgba(155, 123, 255, 0.48) 100%
  );
}

:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt::-webkit-scrollbar-thumb:hover,
:root[data-hermes-theme="${THEME_ID}"] .scrollbar-dt *:not(.scrollbar-overlay)::-webkit-scrollbar-thumb:hover,
:root[data-hermes-theme="${THEME_ID}"] .dt-portal-scrollbar::-webkit-scrollbar-thumb:hover {
  background: linear-gradient(
    180deg,
    rgba(66, 133, 244, 0.85) 0%,
    rgba(56, 217, 245, 0.82) 34%,
    rgba(255, 120, 196, 0.85) 70%,
    rgba(155, 123, 255, 0.88) 100%
  );
}

:root[data-hermes-theme="${THEME_ID}"] .arc-border,
:root[data-hermes-theme="${THEME_ID}"].dark .arc-border {
  --arc-c0: #38d9f5;
  --arc-c1: #ff78c4;
  --arc-c2: #9b7bff;
}

/* Floating "jump to bottom" button gets a matching prism ring */
:root[data-hermes-theme="${THEME_ID}"] .thread-jump-button {
  border-color: rgba(130, 150, 255, 0.42);
  box-shadow:
    0 4px 16px -4px rgba(66, 133, 244, 0.25),
    0 2px 10px -4px rgba(255, 120, 196, 0.22);
}

/* Context usage bar gets rainbow sheen */
:root[data-hermes-theme="${THEME_ID}"] [data-slot="context-usage-bar"] {
  box-shadow: 0 0 0 1px rgba(130, 155, 255, 0.24);
}

/* Respect reduced motion cleanly */
@media (prefers-reduced-motion: reduce) {
  :root[data-hermes-theme="${THEME_ID}"] [data-slot="composer-surface"]::after {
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

  el.textContent = PRISM_CSS

  return () => {
    const existing = document.getElementById(STYLE_ID)

    if (existing) {
      existing.remove()
    }
  }
}

/**
 * Mirror the palette into Hermes's synchronous boot-time user-theme cache so
 * that after choosing "Gemini Prism", reopening Hermes Desktop paints it on
 * frame 0 without falling back to Nous while disk plugins finish scanning.
 */
function syncBootCache() {
  if (typeof window === 'undefined') {
    return
  }

  try {
    const raw = window.localStorage.getItem(USER_THEMES_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    const next = { ...record, [THEME_ID]: GEMINI_PRISM_THEME }
    window.localStorage.setItem(USER_THEMES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Best-effort: restricted storage should never block plugin load.
  }
}

function applyShimmerAttr(enabled) {
  if (typeof document === 'undefined') {
    return
  }

  if (enabled) {
    document.documentElement.removeAttribute('data-gp-shimmer')
  } else {
    document.documentElement.setAttribute('data-gp-shimmer', 'off')
  }
}

export default {
  id: THEME_ID,
  name: 'Gemini Prism Theme',
  register(ctx) {
    syncBootCache()
    const removeStyle = injectStyle()
    ctx.onDispose(removeStyle)

    const shimmerOn = ctx.storage.get(SHIMMER_STORAGE_KEY, true)
    applyShimmerAttr(Boolean(shimmerOn))
    ctx.onDispose(() => {
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-gp-shimmer')
      }
    })

    // 1. Register as a first-class DesktopTheme (Appearance, Cmd-K, /skin)
    ctx.register({
      id: 'theme',
      area: THEMES_AREA,
      data: GEMINI_PRISM_THEME
    })

    // 2. Command-palette toggle for animated rainbow border shimmer
    ctx.register({
      id: 'toggle-shimmer',
      area: PALETTE_AREA,
      data: {
        id: 'gemini-prism-toggle-shimmer',
        label: 'Gemini Prism: 切换炫彩边框流光动画',
        icon: icons.Palette,
        keywords: ['gemini', 'prism', 'theme', 'rainbow', 'gradient', 'shimmer', '炫彩', '渐变'],
        detail: () => (ctx.storage.get(SHIMMER_STORAGE_KEY, true) ? 'on' : 'off'),
        detailVariant: 'state',
        keepOpen: true,
        run: () => {
          const next = !ctx.storage.get(SHIMMER_STORAGE_KEY, true)
          ctx.storage.set(SHIMMER_STORAGE_KEY, next)
          applyShimmerAttr(next)
          host.notify({
            kind: 'info',
            message: next ? 'Gemini Prism 流光动画已开启' : 'Gemini Prism 流光动画已切换为静态炫彩'
          })
        }
      }
    })
  }
}
