/**
 * Example plugin — the authoring + publishing reference. A folder under
 * `src/plugins/` with a `plugin.tsx` that default-exports a `HermesPlugin` is
 * all it takes; `discoverBundledPlugins()` finds and registers it (no import,
 * no registry edit). Delete this folder and everything below is gone.
 *
 * The ONLY import surface is `@hermes/plugin-sdk` (lint-enforced) — the
 * vscode-module model. This one plugin dogfoods the whole authoring kit:
 *  - `render()` contribution — full stateful React in a statusbar slot;
 *  - `ctx.storage` — the count survives reloads (namespaced persistence);
 *  - `host.onEvent('*')` — live gateway stream, counted in the tooltip;
 *  - PALETTE + KEYBINDS contracts — "Example: Reset click counter" in ⌘K
 *    and as a rebindable (default-unbound) action in the keybind panel;
 *  - plugin-local `atom` + `useValue` — module state, leaf subscription;
 *  - `haptic` / `host.notify` / `Tip` / `cn` — the design language.
 *
 * Ships OFF by default (`defaultEnabled: false`): it inventories in
 * Settings ▸ Plugins and registers nothing until the user flips the switch.
 */

import {
  atom,
  cn,
  haptic,
  type HermesPlugin,
  host,
  type KeybindContribution,
  KEYBINDS_AREA,
  PALETTE_AREA,
  type PaletteContribution,
  STATUSBAR_AREAS,
  Tip,
  useI18n,
  useValue
} from '@hermes/plugin-sdk'

const $clicks = atom(0)
const $events = atom(0)

const EXAMPLE_LOCALES = {
  en: {
    counterResetToast: 'Example plugin: counter reset',
    resetCommand: 'Example: Reset click counter'
  },
  zh: {
    counterResetToast: '示例插件：计数已重置',
    resetCommand: '示例：重置点击计数器'
  },
  'zh-hant': {
    counterResetToast: '範例插件：計數已重設',
    resetCommand: '範例：重設點擊計數器'
  }
}

function ClickCounter() {
  const { t } = useI18n()
  const copy = t.shellExtras.examplePlugin
  const count = useValue($clicks)
  const events = useValue($events)
  const gateway = useValue(host.state.gateway)
  const gatewayLabel = t.shellExtras.gatewayPillStates[gateway] ?? gateway

  return (
    <Tip label={copy.statusTip(gatewayLabel, events)}>
      <button
        className={cn(
          'inline-flex h-full items-center gap-1 rounded-none px-1.5 text-[0.6875rem] tabular-nums transition-colors',
          'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground',
          count > 0 && 'text-foreground'
        )}
        onClick={() => {
          haptic('tap')
          // Imperative read in the handler ($atom.get()), reactive read in the
          // render (useValue) — never a stale closure.
          const next = $clicks.get() + 1
          $clicks.set(next)

          if (next % 10 === 0) {
            host.notify({ kind: 'success', message: copy.clicksToast(next) })
          }
        }}
        type="button"
      >
        <span aria-hidden>◉</span>
        <span>{count === 0 ? copy.clickMe : copy.clickedCount(count)}</span>
      </button>
    </Tip>
  )
}

const plugin: HermesPlugin = {
  id: 'example',
  name: 'Example Plugin',
  defaultEnabled: false,
  register(ctx) {
    ctx.i18n.register(EXAMPLE_LOCALES)

    // Persisted count: hydrate once, write through on every change.
    $clicks.set(ctx.storage.get('clicks', 0))
    ctx.onDispose($clicks.listen(clicks => ctx.storage.set('clicks', clicks)))

    // Hear the live gateway stream (deltas, lifecycle, tools — everything).
    ctx.onDispose(host.onEvent('*', () => $events.set($events.get() + 1)))

    const reset = () => {
      $clicks.set(0)
      host.notify({ kind: 'info', message: ctx.i18n.t('counterResetToast') })
    }

    // Provenance (source: 'plugin:example') and the namespaced registry ids
    // (example:counter, …) are stamped by ctx — authors write plain
    // contributions. The shared `example.reset` ACTION id links the palette
    // row's hotkey hint to the keybind panel's live binding.
    ctx.registerMany([
      {
        id: 'counter',
        area: STATUSBAR_AREAS.right,
        order: 100,
        render: () => <ClickCounter />
      },
      {
        id: 'reset',
        area: PALETTE_AREA,
        data: {
          id: 'example.reset',
          action: 'example.reset',
          label: ctx.i18n.t('resetCommand'),
          keywords: ['example', 'plugin', 'counter'],
          run: reset
        } satisfies PaletteContribution
      },
      {
        id: 'reset',
        area: KEYBINDS_AREA,
        data: {
          id: 'example.reset',
          label: ctx.i18n.t('resetCommand'),
          defaults: [],
          run: reset
        } satisfies KeybindContribution
      }
    ])
  }
}

export default plugin
