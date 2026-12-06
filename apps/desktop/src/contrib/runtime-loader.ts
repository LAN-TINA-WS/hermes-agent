/**
 * Runtime plugin loader — plugins as CODE, not registry edits, loaded after
 * build time. The pipeline every non-bundled plugin takes:
 *
 *   source (plain ESM js) -> [integrity check] -> bare-specifier rewrite
 *   (`@hermes/plugin-sdk` / `react*` -> live shim blobs, see sdk/runtime.ts)
 *   -> blob `import()` -> validate default HermesPlugin -> register(ctx)
 *
 * Loading the same plugin id again disposes the previous registrations first
 * (agent rewrites a plugin file -> clean reload). Failures toast + log; a
 * broken plugin can never take the app down.
 *
 * Sources today: the in-repo runtime example (`?raw`, proves the pipeline)
 * and `<hermes home>/desktop-plugins/<name>/plugin.js` on disk — the door the
 * agent writes through.
 *
 * SECURITY — this is NOT a capability boundary. A loaded plugin is evaluated
 * as ESM in the renderer realm with FULL app authority: the React singleton,
 * the whole SDK (`host.request` gateway RPC, `ctx.rest`, storage, `navigate`).
 * The isolation here is *error* isolation only (ContribBoundary, isolated
 * listeners) — a plugin can't crash the app, but it can do anything the app
 * can. That's acceptable for local sources (disk files can already run code),
 * and `integrity` only proves the bytes match a hash — it does NOT sandbox.
 * A remote source (https + allowlist) must NOT reuse this pipeline as-is:
 * it needs a real boundary (iframe/worker + CSP + capability gating) before
 * it can land. The `{ integrity }` option is the transport seam, not the
 * trust seam.
 */

import { installPluginSdk, sdkImportMap } from '@/sdk/runtime'
import { notifyError } from '@/store/notifications'

import { createPluginContext, type HermesPlugin } from './plugin'
import { disposeAllSafely } from './plugins'
import { dropPlugin, pluginActive, type PluginKind, publishPlugin } from './plugins-store'

interface LoadOptions {
  /** Absolute plugin.js path (disk plugins) — recorded for reveal/inventory. */
  file?: string
  /** `sha256-<base64>` — verified against the source before evaluation. */
  integrity?: string
  /** Inventory bucket; the disk door is the default runtime source. */
  kind?: PluginKind
}

/** Live runtime plugins: id -> disposers (unload/reload support). */
const loaded = new Map<string, (() => void)[]>()

export interface ImportSpecifierSpan {
  end: number
  quote: '"' | "'"
  spec: string
  start: number
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield'
])

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function skipWhitespaceAndComments(source: string, index: number): number {
  let i = index
  const len = source.length

  while (i < len) {
    const ch = source[i]

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i += 1
      continue
    }

    if (ch === '/' && source[i + 1] === '/') {
      i += 2

      while (i < len && source[i] !== '\n') {
        i += 1
      }

      continue
    }

    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close === -1 ? len : close + 2
      continue
    }

    break
  }

  return i
}

function readStringLiteral(source: string, start: number): ImportSpecifierSpan | null {
  const quote = source[start]

  if (quote !== "'" && quote !== '"') {
    return null
  }

  let i = start + 1
  const len = source.length

  while (i < len) {
    const ch = source[i]

    if (ch === '\\') {
      i += 2
      continue
    }

    if (ch === quote) {
      return {
        end: i + 1,
        quote,
        spec: source.slice(start + 1, i),
        start
      }
    }

    if (ch === '\n' || ch === '\r') {
      return null
    }

    i += 1
  }

  return null
}

/**
 * Lexer-level scanner for real ESM import specifiers (`from '…'`, side-effect
 * `import '…'`, and dynamic `import('…')`). Skips comments, string literals,
 * template literals, and regex literals so prose or text like `from 'desktop'`
 * inside strings/comments is never misclassified or rewritten.
 */
export function scanImportSpecifiers(source: string): ImportSpecifierSpan[] {
  const spans: ImportSpecifierSpan[] = []
  const len = source.length
  const templateBraceDepths: number[] = []
  let braceDepth = 0
  let i = 0
  let prevTokenKind: 'dot' | 'ident' | 'other' | 'regex-ok' = 'regex-ok'
  let prevIdent = ''

  const skipTemplateTail = (pos: number): number => {
    let cur = pos

    while (cur < len) {
      const ch = source[cur]

      if (ch === '\\') {
        cur += 2
        continue
      }

      if (ch === '`') {
        return cur + 1
      }

      if (ch === '$' && source[cur + 1] === '{') {
        templateBraceDepths.push(braceDepth)
        braceDepth += 1
        prevTokenKind = 'regex-ok'

        return cur + 2
      }

      cur += 1
    }

    return len
  }

  while (i < len) {
    const ch = source[i]

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i += 1
      continue
    }

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2

      while (i < len && source[i] !== '\n') {
        i += 1
      }

      continue
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close === -1 ? len : close + 2
      continue
    }

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const lit = readStringLiteral(source, i)
      i = lit ? lit.end : i + 1
      prevTokenKind = 'other'
      prevIdent = ''
      continue
    }

    // Template literal
    if (ch === '`') {
      i = skipTemplateTail(i + 1)
      prevTokenKind = 'other'
      prevIdent = ''
      continue
    }

    // Regex literal vs division operator
    if (
      ch === '/' &&
      (prevTokenKind === 'regex-ok' || (prevTokenKind === 'ident' && REGEX_PRECEDING_KEYWORDS.has(prevIdent)))
    ) {
      i += 1
      let inClass = false

      while (i < len) {
        const rc = source[i]

        if (rc === '\\') {
          i += 2
          continue
        }

        if (rc === '[') {
          inClass = true
          i += 1
          continue
        }

        if (rc === ']' && inClass) {
          inClass = false
          i += 1
          continue
        }

        if (rc === '/' && !inClass) {
          i += 1

          while (i < len && isIdentPart(source[i])) {
            i += 1
          }

          break
        }

        if (rc === '\n' || rc === '\r') {
          break
        }

        i += 1
      }

      prevTokenKind = 'other'
      prevIdent = ''
      continue
    }

    if (ch === '{') {
      braceDepth += 1
      i += 1
      prevTokenKind = 'regex-ok'
      prevIdent = ''
      continue
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      i += 1

      if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
        templateBraceDepths.pop()
        i = skipTemplateTail(i)
        prevTokenKind = 'other'
      } else {
        prevTokenKind = 'regex-ok'
      }

      prevIdent = ''
      continue
    }

    if (isIdentStart(ch)) {
      const start = i
      i += 1

      while (i < len && isIdentPart(source[i])) {
        i += 1
      }

      const word = source.slice(start, i)

      if (prevTokenKind !== 'dot') {
        if (word === 'from') {
          const after = skipWhitespaceAndComments(source, i)
          const lit = readStringLiteral(source, after)

          if (lit) {
            spans.push(lit)
            i = lit.end
            prevTokenKind = 'other'
            prevIdent = ''
            continue
          }
        } else if (word === 'import') {
          const after = skipWhitespaceAndComments(source, i)
          const directLit = readStringLiteral(source, after)

          if (directLit) {
            spans.push(directLit)
            i = directLit.end
            prevTokenKind = 'other'
            prevIdent = ''
            continue
          }

          if (source[after] === '(') {
            const argStart = skipWhitespaceAndComments(source, after + 1)
            const dynLit = readStringLiteral(source, argStart)

            if (dynLit) {
              spans.push(dynLit)
              i = dynLit.end
              prevTokenKind = 'other'
              prevIdent = ''
              continue
            }
          }
        }
      }

      prevTokenKind = 'ident'
      prevIdent = word
      continue
    }

    prevIdent = ''

    if (ch === '.') {
      prevTokenKind = 'dot'
    } else if ('([,;:=!&|?+-*%^~<>'.includes(ch)) {
      prevTokenKind = 'regex-ok'
    } else {
      prevTokenKind = 'other'
    }

    i += 1
  }

  return spans
}

/** Rewrite ONLY mapped import specifiers (@hermes/plugin-sdk, react*) to their
 *  live shim blob URLs — never occurrences inside strings/comments. */
export function rewriteSpecifiers(source: string): string {
  const map = sdkImportMap()
  const spans = scanImportSpecifiers(source)

  if (spans.length === 0) {
    return source
  }

  let out = ''
  let cursor = 0

  for (const span of spans) {
    const replacement = map[span.spec]

    if (!replacement) {
      continue
    }

    out += source.slice(cursor, span.start)
    out += `${span.quote}${replacement}${span.quote}`
    cursor = span.end
  }

  return cursor === 0 ? source : out + source.slice(cursor)
}

/** Bare import specifiers the loader can't resolve (not relative/URL, not in
 *  the SDK map). Surfaced up-front so they don't fail as a cryptic native
 *  "Failed to resolve module specifier" from the blob import. */
export function unsupportedImports(source: string): string[] {
  const map = sdkImportMap()
  const bare = new Set<string>()

  for (const { spec } of scanImportSpecifiers(source)) {
    // Skip relative/absolute (./ ../ /) and any URL scheme (blob: http(s):).
    if (spec && !/^[./]/.test(spec) && !/^[a-z][a-z0-9+.-]*:/i.test(spec) && !map[spec]) {
      bare.add(spec)
    }
  }

  return [...bare]
}

async function verifyIntegrity(source: string, integrity: string): Promise<boolean> {
  const [algo, expected] = integrity.split('-', 2)

  if (algo !== 'sha256' || !expected) {
    return false
  }

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
  // Standard SRI base64 (`sha256-<base64>`) — a base64url-encoded hash won't match.
  const actual = btoa(String.fromCharCode(...new Uint8Array(digest)))

  return actual === expected
}

export function unloadRuntimePlugin(id: string): void {
  const disposers = loaded.get(id)

  try {
    if (disposers) {
      disposeAllSafely(disposers, id)
    }
  } finally {
    loaded.delete(id)
  }
}

/** Evaluate + register one runtime plugin. Returns its id, or null on failure. */
export async function loadRuntimePlugin(
  source: string,
  origin: string,
  options: LoadOptions = {}
): Promise<null | string> {
  installPluginSdk()

  try {
    if (options.integrity && !(await verifyIntegrity(source, options.integrity))) {
      throw new Error(`integrity check failed for ${origin}`)
    }

    const unsupported = unsupportedImports(source)

    if (unsupported.length > 0) {
      throw new Error(
        `unsupported import${unsupported.length > 1 ? 's' : ''}: ${unsupported.join(', ')} — ` +
          `runtime plugins may only import @hermes/plugin-sdk and react`
      )
    }

    const url = URL.createObjectURL(new Blob([rewriteSpecifiers(source)], { type: 'text/javascript' }))

    let mod: { default?: HermesPlugin }

    try {
      mod = await import(/* @vite-ignore */ url)
    } finally {
      URL.revokeObjectURL(url)
    }

    const plugin = mod.default

    if (!plugin?.id || typeof plugin.register !== 'function') {
      throw new Error(`${origin} has no valid default HermesPlugin export`)
    }

    const record = {
      id: plugin.id,
      name: plugin.name ?? plugin.id,
      kind: options.kind ?? 'disk',
      file: options.file
    }

    const activate = () => {
      // Reload = dispose the previous incarnation, then register fresh.
      unloadRuntimePlugin(plugin.id)
      const disposers: (() => void)[] = []

      try {
        plugin.register(createPluginContext(plugin.id, dispose => disposers.push(dispose)))
        loaded.set(plugin.id, disposers)
        publishPlugin({ ...record, status: 'loaded' })
      } catch (error) {
        // Roll back every contribution/socket/listener registered before the throw.
        disposeAllSafely(disposers, plugin.id)
        loaded.delete(plugin.id)
        publishPlugin({
          ...record,
          status: 'error',
          error: error instanceof Error ? error.message : String(error)
        })
        throw error
      }
    }

    publishPlugin({ ...record, status: 'disabled' }, { activate, deactivate: () => unloadRuntimePlugin(plugin.id) })

    // A disabled plugin still inventories (settings shows it, toggle
    // reactivates via the handle above) — it just never registers.
    if (pluginActive(plugin.id, plugin.defaultEnabled ?? true)) {
      activate()
    }

    return plugin.id
  } catch (error) {
    console.error(`[plugins] runtime load failed (${origin})`, error)
    notifyError(error, `Plugin "${origin}" failed to load`)
    publishPlugin({
      id: origin,
      name: origin,
      kind: options.kind ?? 'disk',
      file: options.file,
      status: 'error',
      error: error instanceof Error ? error.message : String(error)
    })

    return null
  }
}

// ---------------------------------------------------------------------------
// The on-disk plugin door: `<hermes home>/desktop-plugins/<name>/plugin.js`
// (agent- or user-written). SELF-MAINTAINING — no reload ceremony:
//  - each plugin.js is fs-watched (the preview watcher IPC, debounced in
//    main): saving the file hot-reloads the plugin in place;
//  - the directory itself is fs-watched too (watchDirectory IPC), so new
//    folders load + removed ones unload on the change tick; older Electron
//    shells without watchDirectory fall back to the slow visible-tab poll.
// Panes land via placement adoption and STAY where the user drags them —
// the tree treats not-yet-loaded pane ids as hidden, so boot and reload are
// collapse -> appear, never a placeholder flash.
// ---------------------------------------------------------------------------

const DISK_POLL_MS = 5_000
const MISSING_DIR_POLL_MS = 60_000

interface DiskPlugin {
  file: string
  /** Loaded plugin id (null while broken — kept so a fixing save reloads). */
  id: null | string
  watchId: null | string
}

const disk = new Map<string, DiskPlugin>()
let watching = false
let scanning = false

async function loadDiskPlugin(name: string, file: string): Promise<void> {
  const desktop = window.hermesDesktop!
  const entry = disk.get(name)
  const prevId = entry?.id

  try {
    const { text } = await desktop.readFileText(file)
    const id = await loadRuntimePlugin(text, name, { file })

    // A hot-edit that changes `plugin.id`: loadRuntimePlugin only disposes the
    // NEW id, so unload the previous incarnation here or its contributions +
    // inventory row orphan.
    if (id && prevId && prevId !== id) {
      unloadRuntimePlugin(prevId)
      dropPlugin(prevId)
    }

    if (entry) {
      entry.id = id ?? entry.id
    }

    // A fixing save under a different plugin id — drop the folder-named
    // error record so the inventory shows one row, not a ghost.
    if (id && id !== name) {
      dropPlugin(name)
    }
  } catch {
    // File vanished mid-read — the next scan reconciles.
  }
}

async function scanDiskPlugins(): Promise<boolean> {
  const desktop = window.hermesDesktop

  // Re-entrancy guard: the poll must not overlap a slow in-flight scan
  // (reads/loads can exceed the interval).
  if (!desktop || scanning) {
    return false
  }

  scanning = true

  try {
    // The plugin root is a LOCAL Electron path, resolved independently of the
    // connected backend — a remote backend's hermes_home is a remote path and
    // yields `undefined/desktop-plugins` here (#66899).
    const root = await desktop.desktopPluginsRoot?.()

    if (!root) {
      return false
    }

    const { entries, error } = await desktop.readDir(root)

    if (error) {
      return false
    }

    const seen = new Set<string>()

    for (const dir of entries.filter(e => e.isDirectory)) {
      seen.add(dir.name)

      if (disk.has(dir.name)) {
        continue
      }

      const file = `${dir.path}/plugin.js`

      try {
        await desktop.readFileText(file)
      } catch {
        continue // No plugin.js (yet) — not a plugin folder.
      }

      const record: DiskPlugin = { file, id: null, watchId: null }
      disk.set(dir.name, record)
      await loadDiskPlugin(dir.name, file)

      try {
        record.watchId = (await desktop.watchPreviewFile(file)).id
      } catch {
        // Unwatchable — the poll still reconciles new folders; edits need a
        // manual "Reload desktop plugins".
      }
    }

    // Folder deleted -> plugin gone, cleanly (inventory row included).
    for (const [name, record] of disk) {
      if (seen.has(name)) {
        continue
      }

      if (record.id) {
        unloadRuntimePlugin(record.id)
        dropPlugin(record.id)
      }

      dropPlugin(name)

      if (record.watchId) {
        void desktop.stopPreviewFileWatch(record.watchId)
      }

      disk.delete(name)
    }

    return true
  } catch {
    // No desktop-plugins dir (or no gateway yet) — nothing to reconcile.
    return false
  } finally {
    scanning = false
  }
}

/** Manual rescan (the ⌘K "Reload desktop plugins" fallback). */
export const discoverRuntimePlugins = scanDiskPlugins

/** Start the self-maintaining disk door: initial scan, per-file hot reload,
 *  fs-watched folder reconciliation (poll fallback on older shells). Idempotent. */
export function watchRuntimePlugins(): void {
  const desktop = window.hermesDesktop

  if (watching || !desktop) {
    return
  }

  watching = true

  let dirWatchId: null | string = null

  desktop.onPreviewFileChanged(({ id }) => {
    // Directory tick: a plugin folder appeared or vanished — reconcile.
    if (dirWatchId && id === dirWatchId) {
      void scanDiskPlugins()

      return
    }

    for (const [name, record] of disk) {
      if (record.watchId === id) {
        void loadDiskPlugin(name, record.file)

        return
      }
    }
  })

  const startDirWatch = async (): Promise<boolean> => {
    if (!desktop.watchDirectory) {
      return false
    }

    try {
      // Same Electron-local root as the scanner — never the backend's
      // hermes_home, which is a remote path in remote mode (#66899).
      const root = await desktop.desktopPluginsRoot?.()

      if (!root) {
        return false
      }

      dirWatchId = (await desktop.watchDirectory(root)).id

      return true
    } catch {
      // Dir missing (no plugins yet) or unwatchable — fall back to the poll,
      // which also handles the dir being created later.
      return false
    }
  }

  void scanDiskPlugins().then(async dirExists => {
    const watched = await startDirWatch()

    if (watched) {
      return
    }

    let exists = dirExists

    // Back off to 60s when desktop-plugins does not exist yet so fresh
    // installs aren't polling ENOENT every 5s; keep 5s if the dir exists on
    // older shells lacking watchDirectory.
    const schedulePoll = () => {
      window.setTimeout(
        () => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
            schedulePoll()

            return
          }

          void scanDiskPlugins().then(async nextExists => {
            exists = nextExists

            // The dir may have been created since — upgrade to the watch and
            // retire this poll once it lands.
            if (dirWatchId === null && nextExists) {
              const upgraded = await startDirWatch()

              if (upgraded) {
                return
              }
            }

            schedulePoll()
          })
        },
        exists ? DISK_POLL_MS : MISSING_DIR_POLL_MS
      )
    }

    schedulePoll()
  })
}
