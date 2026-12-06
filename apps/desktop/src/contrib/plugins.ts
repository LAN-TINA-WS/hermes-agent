/**
 * Plugin discovery — both delivery modes:
 *
 *  - BUNDLED: every `src/plugins/<name>/plugin.{ts,tsx}` default-exporting a
 *    `HermesPlugin` registers automatically (vite glob — drop a folder in).
 *    None ship in-tree today; reference/demo plugins live in the companion
 *    `hermes-example-plugins` repo.
 *  - RUNTIME: the on-disk door (`<hermes home>/desktop-plugins/<name>/plugin.js`)
 *    — the agent's/user's door, watched + hot-reloaded by the runtime loader.
 */

import { createPluginContext, type HermesPlugin } from './plugin'
import { pluginActive, publishPlugin } from './plugins-store'
import { watchRuntimePlugins } from './runtime-loader'

export interface BundledPluginManifest {
  defaultEnabled?: boolean
  id: string
  name?: string
}

// Tiny metadata manifests load eagerly so Settings -> Plugins can list every
// bundled plugin immediately; the heavy plugin implementations (`plugin.tsx`,
// CSS, i18n, UI trees like Kanban's ~4,500 LoC) stay lazy and never enter the
// boot bundle unless the plugin is enabled.
const manifests = import.meta.glob<{ default: BundledPluginManifest }>('../plugins/*/manifest.{ts,tsx}', {
  eager: true
})
const lazyModules = import.meta.glob<{ default: HermesPlugin }>('../plugins/*/plugin.{ts,tsx}')

function pluginFolder(path: string): string {
  return path.replace(/\/(?:manifest|plugin)\.[a-z]+$/i, '')
}

export function disposeAllSafely(disposers: (() => void)[], label: string): void {
  for (let i = disposers.length - 1; i >= 0; i -= 1) {
    try {
      disposers[i]()
    } catch (error) {
      console.error(`[plugins] ${label} disposer failed`, error)
    }
  }
}

export function createBundledPluginHandle(
  manifest: BundledPluginManifest,
  loadModule: () => Promise<{ default: HermesPlugin }>
) {
  const record = { id: manifest.id, name: manifest.name ?? manifest.id, kind: 'bundled' as const }
  let disposers: (() => void)[] = []
  let cachedPlugin: HermesPlugin | null = null
  let activationSeq = 0

  const deactivate = () => {
    activationSeq += 1
    const current = disposers
    disposers = []
    disposeAllSafely(current, record.id)
  }

  const activate = async () => {
    const seq = (activationSeq += 1)
    const previous = disposers
    disposers = []
    disposeAllSafely(previous, record.id)

    let plugin = cachedPlugin

    if (!plugin) {
      try {
        const mod = await loadModule()
        plugin = mod.default
      } catch (error) {
        if (seq !== activationSeq) {
          return
        }

        console.error(`[plugins] ${record.id} failed to load`, error)
        publishPlugin({ ...record, status: 'error', error: error instanceof Error ? error.message : String(error) })

        return
      }

      if (seq !== activationSeq) {
        return
      }

      if (!plugin?.id || typeof plugin.register !== 'function') {
        const message = `Bundled plugin "${record.id}" has no valid default HermesPlugin export`
        console.warn(`[plugins] ${message}`)
        publishPlugin({ ...record, status: 'error', error: message })

        return
      }

      cachedPlugin = plugin
    }

    const nextDisposers: (() => void)[] = []

    try {
      plugin.register(createPluginContext(record.id, dispose => nextDisposers.push(dispose)))
      disposers = nextDisposers
      publishPlugin({ ...record, status: 'loaded' })
    } catch (error) {
      // Roll back every contribution/socket/listener registered before the throw.
      disposeAllSafely(nextDisposers, record.id)
      console.error(`[plugins] ${record.id} failed to register`, error)
      publishPlugin({ ...record, status: 'error', error: error instanceof Error ? error.message : String(error) })
    }
  }

  return { activate, deactivate, record }
}

// One-shot init guard. Contributions themselves register by id (re-registering
// is idempotent), but the disk-door watcher setup below (watchRuntimePlugins)
// must NOT run twice — so discovery is guarded to a single pass, not re-run on
// HMR.
let loaded = false

export function discoverBundledPlugins(): void {
  if (loaded) {
    return
  }

  loaded = true

  const loadersByFolder = new Map<string, () => Promise<{ default: HermesPlugin }>>()

  for (const [path, loader] of Object.entries(lazyModules)) {
    loadersByFolder.set(pluginFolder(path), loader)
  }

  for (const [path, mod] of Object.entries(manifests)) {
    const manifest = mod.default
    const loader = loadersByFolder.get(pluginFolder(path))

    if (!manifest?.id || !loader) {
      console.warn(`[plugins] ${path} has no valid manifest or matching plugin module — skipped`)

      continue
    }

    // Same inventory + live-toggle contract as runtime plugins: each bundled
    // plugin publishes a record with activate/deactivate handles, and a
    // persisted disable survives boots by skipping registration (and import!) here.
    const { activate, deactivate, record } = createBundledPluginHandle(manifest, loader)

    publishPlugin({ ...record, status: 'disabled' }, { activate, deactivate })

    if (pluginActive(manifest.id, manifest.defaultEnabled ?? true)) {
      void activate()
    }
  }

  // The SELF-MAINTAINING disk door (fs-watched hot reloads, slow folder
  // reconciliation) — the runtime loader pipeline's real, shipping consumer.
  watchRuntimePlugins()
}
