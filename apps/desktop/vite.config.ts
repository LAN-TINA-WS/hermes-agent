import fs from 'fs'
import path from 'path'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// `hgui` symlinks a worktree's node_modules to the main checkout. Vite realpaths
// those before enforcing server.fs.allow, so codicon/font assets resolve outside
// the worktree root and 404. Whitelist the real node_modules locations.
const real = (p: string): string | null => {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

const fsAllow = [
  ...new Set(
    [
      path.resolve(__dirname, '../..'),
      real(path.resolve(__dirname, 'node_modules')),
      real(path.resolve(__dirname, '../../node_modules'))
    ].filter((p): p is string => p !== null)
  )
]

// The dev-only render/state churn counters (src/debug) must be imported
// STATICALLY above react-dom — react-dom captures the devtools hook at module
// init, so a dynamic import lands too late and observes zero commits. A static
// side-effect import can't be tree-shaken, so instead the whole graph is
// aliased out of any non-dev build. `command === 'serve'` covers `vite dev`;
// the perf harness opts a production build back in with VITE_PERF_PROBE=1.
const debugEntry = (command: string, env: Record<string, string>) =>
  command === 'serve' || env.VITE_PERF_PROBE === '1'
    ? path.resolve(__dirname, './src/debug/dev-only.ts')
    : path.resolve(__dirname, './src/debug/dev-only.noop.ts')

// The emoji picker (frimousse) fetches `<emojibaseUrl>/<locale>/data.json` at
// runtime. Its default is a CDN; Electron must work offline, so serve the
// bundled emojibase-data package at a stable local path instead — middleware
// in dev, emitted assets in the build. Only the files a locale actually needs.
const emojibaseDir =
  real(path.resolve(__dirname, 'node_modules/emojibase-data')) ??
  real(path.resolve(__dirname, '../../node_modules/emojibase-data'))

const EMOJIBASE_PATH = /^[a-z-]+\/(data|messages|shortcodes\/emojibase)\.json$/

// `@tabler/icons-react@3.44.0` declares `"module": "./dist/esm/tabler-icons-react.mjs"`,
// which does not exist in the published package, forcing bundlers onto the
// un-tree-shakeable 3.5 MB CJS bundle (all 6,146 icons). Rewrite named imports
// from `@tabler/icons-react` to per-icon ESM modules — loading the published
// per-icon `.mjs` when present and falling back to extracting the single icon
// definition from the CJS bundle otherwise.
const tablerDir =
  real(path.resolve(__dirname, 'node_modules/@tabler/icons-react')) ??
  real(path.resolve(__dirname, '../../node_modules/@tabler/icons-react'))

const TABLER_VIRTUAL_PREFIX = '\0hermes-tabler-icon:'
const TABLER_IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*['"]@tabler\/icons-react['"]\s*;?/g

const tablerIconsEsm = () => {
  let cjsRaw: string | null | undefined
  const cjsIconCache = new Map<string, { args: string; node: string } | null>()

  const lookupCjsIcon = (iconName: string): { args: string; node: string } | null => {
    if (cjsIconCache.has(iconName)) {
      return cjsIconCache.get(iconName) ?? null
    }

    if (cjsRaw === undefined) {
      const cjsPath = tablerDir ? path.join(tablerDir, 'dist', 'cjs', 'tabler-icons-react.cjs') : null
      cjsRaw = cjsPath && fs.existsSync(cjsPath) ? fs.readFileSync(cjsPath, 'utf8') : null
    }

    if (!cjsRaw) {
      cjsIconCache.set(iconName, null)

      return null
    }

    const marker = `const ${iconName} = createReactComponent(`
    const declPos = cjsRaw.indexOf(marker)

    if (declPos === -1) {
      cjsIconCache.set(iconName, null)

      return null
    }

    const declEnd = cjsRaw.indexOf(');', declPos + marker.length)

    if (declEnd === -1) {
      cjsIconCache.set(iconName, null)

      return null
    }

    const rawArgs = cjsRaw.slice(declPos + marker.length, declEnd)
    const nodePos = cjsRaw.lastIndexOf('const __iconNode', declPos)

    if (nodePos === -1) {
      cjsIconCache.set(iconName, null)

      return null
    }

    const eqPos = cjsRaw.indexOf(' = ', nodePos)
    const nodeEnd = cjsRaw.indexOf(';', eqPos)

    if (eqPos === -1 || nodeEnd === -1 || nodeEnd > declPos) {
      cjsIconCache.set(iconName, null)

      return null
    }

    const nodeVar = cjsRaw.slice(nodePos + 'const '.length, eqPos).trim()
    const node = cjsRaw.slice(eqPos + 3, nodeEnd).trim()
    const entry = { args: rawArgs.replace(nodeVar, '__iconNode'), node }
    cjsIconCache.set(iconName, entry)

    return entry
  }

  return {
    name: 'hermes:tabler-icons-esm',
    enforce: 'pre' as const,
    resolveId(source: string) {
      if (source.startsWith(TABLER_VIRTUAL_PREFIX)) {
        return source
      }

      return null
    },
    load(id: string) {
      if (!id.startsWith(TABLER_VIRTUAL_PREFIX) || !tablerDir) {
        return null
      }

      const iconName = id.slice(TABLER_VIRTUAL_PREFIX.length)
      const createComponentPath = path.join(tablerDir, 'dist', 'esm', 'createReactComponent.mjs').replace(/\\/g, '/')
      const esmIconPath = path.join(tablerDir, 'dist', 'esm', 'icons', `${iconName}.mjs`)

      if (fs.existsSync(esmIconPath)) {
        const esmSource = fs.readFileSync(esmIconPath, 'utf8')

        return esmSource.replace(
          /from\s+['"]\.\.\/createReactComponent\.mjs['"]/,
          `from ${JSON.stringify(createComponentPath)}`
        )
      }

      const entry = lookupCjsIcon(iconName)

      if (!entry) {
        return null
      }

      return [
        `import createReactComponent from ${JSON.stringify(createComponentPath)};`,
        `const __iconNode = ${entry.node};`,
        `export default /*#__PURE__*/ createReactComponent(${entry.args});`
      ].join('\n')
    },
    transform: {
      filter: {
        code: '@tabler/icons-react',
        id: /\.[cm]?[jt]sx?$/
      },
      handler(code: string, id: string) {
        if (!tablerDir || id.includes('node_modules')) {
          return null
        }

        let changed = false

        const rewritten = code.replace(TABLER_IMPORT_RE, (full, body: string) => {
          const specs = body
            .split(',')
            .map(part => part.trim())
            .filter(Boolean)

          const lines: string[] = []
          const keptTypes: string[] = []

          for (const spec of specs) {
            if (spec.startsWith('type ')) {
              keptTypes.push(spec)

              continue
            }

            const match = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(spec)

            if (!match) {
              return full
            }

            const [, imported, local = imported] = match

            if (!imported.startsWith('Icon')) {
              return full
            }

            lines.push(`import ${local} from ${JSON.stringify(TABLER_VIRTUAL_PREFIX + imported)};`)
          }

          if (lines.length === 0) {
            return full
          }

          changed = true

          if (keptTypes.length > 0) {
            lines.unshift(`import { ${keptTypes.join(', ')} } from '@tabler/icons-react';`)
          }

          return lines.join('\n')
        })

        return changed ? { code: rewritten, map: null } : null
      }
    }
  }
}

const assertBootPreloads = () => ({
  name: 'hermes:assert-boot-preloads',
  generateBundle(_options: unknown, bundle: Record<string, { type: string; source?: string | Uint8Array }>) {
    const htmlAsset = bundle['index.html']

    if (!htmlAsset || htmlAsset.type !== 'asset' || typeof htmlAsset.source !== 'string') {
      return
    }

    const forbidden = [...htmlAsset.source.matchAll(/(?:href|src)="\.\/assets\/([^"]+)"/g)]
      .map(match => match[1])
      .filter(name => /^(mermaid|shiki|katex)-.+\.js$/i.test(name))

    if (forbidden.length > 0) {
      throw new Error(`Boot bundle regression: dist/index.html eagerly references lazy chunks: ${forbidden.join(', ')}`)
    }
  }
})

const emojibaseAssets = () => ({
  name: 'hermes:emojibase-assets',
  configureServer(server: {
    middlewares: { use: (route: string, handler: (req: any, res: any, next: () => void) => void) => void }
  }) {
    server.middlewares.use('/emojibase', (req, res, next) => {
      const rel = (req.url ?? '').split('?')[0].replace(/^\/+/, '')

      if (!emojibaseDir || !EMOJIBASE_PATH.test(rel)) {
        return next()
      }
      fs.readFile(path.join(emojibaseDir, rel), (err: unknown, buf: Buffer) => {
        if (err) {
          return next()
        }
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        res.end(buf)
      })
    })
  },
  generateBundle(this: { emitFile: (asset: { type: 'asset'; fileName: string; source: Uint8Array }) => void }) {
    if (!emojibaseDir) {
      return
    }

    for (const rel of ['en/data.json', 'en/messages.json', 'en/shortcodes/emojibase.json']) {
      this.emitFile({
        type: 'asset',
        fileName: `emojibase/${rel}`,
        source: fs.readFileSync(path.join(emojibaseDir, rel))
      })
    }
  }
})

export default defineConfig(({ command }) => ({
  base: './',
  plugins: [tablerIconsEsm(), react(), tailwindcss(), emojibaseAssets(), assertBootPreloads()],
  css: {
    // Pin an explicit (empty) PostCSS config. Tailwind is handled entirely by
    // `@tailwindcss/vite`, so the renderer needs no PostCSS plugins — and
    // without this, Vite's `postcss-load-config` walks UP the filesystem
    // looking for a stray `postcss.config.*` / `tailwind.config.*`. The desktop
    // build runs from inside the user's home tree (e.g.
    // `C:\Users\<name>\AppData\Local\hermes\hermes-agent\apps\desktop`), so an
    // unrelated Tailwind v3 config higher up the tree gets picked up and
    // reprocesses our v4 stylesheet, failing the build with
    // "`@layer base` is used but no matching `@tailwind base` directive is
    // present." Pinning the config makes the build hermetic.
    postcss: { plugins: [] }
  },
  build: {
    // The renderer intentionally ships FEW chunks (not one, not thousands):
    //   · `codeSplitting: false` (the old setup) inlines every `lazy()` /
    //     dynamic import into the entry, so heavyweight lazy-only deps
    //     (mermaid, shiki grammars, katex) are parsed + evaluated on every
    //     cold start even though nothing rendered them. By the time the
    //     bundle hit ~28 MB that eval was ~1s of launch on an M-series.
    //   · Default splitting emits a chunk per shiki grammar/theme — thousands
    //     of files, which electron-builder OOMs scanning (#38888).
    // `advancedChunks` is the middle ground: heavyweight libraries merge into
    // a handful of named vendor chunks loaded on first use, app-level dynamic
    // imports stay lazy, and the file count stays in the tens.
    chunkSizeWarningLimit: 25000,
    rolldownOptions: {
      output: {
        advancedChunks: {
          groups: [
            // Shared foundations FIRST (first match wins): an unmatched
            // module shared by the entry and a heavy chunk gets merged INTO
            // the heavy chunk, and the entry then statically imports 19 MB of
            // shiki or 3 MB of mermaid just to reach react/preload-helper/hast
            // utils — putting the heavy chunk right back on the boot path.
            { name: 'vendor-preload', test: /vite[\\/]preload-helper|preload-helper/ },
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            {
              name: 'vendor-md',
              test: /node_modules[\\/](property-information|hast-util-[^\\/]+|mdast-util-[^\\/]+|micromark[^\\/]*|unist-util-[^\\/]+|vfile[^\\/]*|unified|stringify-entities|space-separated-tokens|comma-separated-tokens|zwitch|html-void-elements|devlop|style-to-js|style-to-object|clsx)[\\/]/
            },
            // Shared utility packages the entry ALSO uses — kept out of the
            // heavy groups for the same boot-path reason.
            {
              name: 'vendor-util',
              test: /node_modules[\\/](lodash-es|es-toolkit|uuid|dayjs|d3-array|d3-color|d3-force|d3-interpolate|d3-time[^\\/]*|dompurify|stylis)[\\/]/
            },
            // One chunk per heavyweight, lazy-only library family.
            {
              name: 'mermaid',
              test: /node_modules[\\/](mermaid|cytoscape|dagre|khroma|elkjs|d3|d3-[^\\/]+|@mermaid-js)[\\/]/
            },
            // Keep `@shikijs/langs/*` out of the core shiki chunk so grammars
            // stay individually lazy-loaded on first use instead of inflating
            // the core chunk.
            {
              name: 'shiki',
              test: /node_modules[\\/](shiki|@shikijs[\\/](?:core|engine-javascript|primitive|vscode-textmate|themes|types)|oniguruma-to-es|oniguruma-parser|regex(-[^\\/]+)?)[\\/]/
            },
            { name: 'katex', test: /node_modules[\\/]katex[\\/]/ }
          ]
        }
      }
    }
  },
  resolve: {
    alias: {
      '@/debug/dev-only': debugEntry(command, process.env as Record<string, string>),
      ...(process.env.VITEST
        ? { '@/i18n/test-locales': path.resolve(__dirname, './src/i18n/test-locales.vitest.ts') }
        : {}),
      '@': path.resolve(__dirname, './src'),
      '@hermes/plugin-sdk': path.resolve(__dirname, './src/sdk/index.ts'),
      '@hermes/shared/billing': path.resolve(__dirname, '../shared/src/billing-types.ts'),
      '@hermes/shared': path.resolve(__dirname, '../shared/src'),
      react: path.resolve(__dirname, '../../node_modules/react'),
      'react-dom': path.resolve(__dirname, '../../node_modules/react-dom'),
      'react/jsx-dev-runtime': path.resolve(__dirname, '../../node_modules/react/jsx-dev-runtime.js'),
      'react/jsx-runtime': path.resolve(__dirname, '../../node_modules/react/jsx-runtime.js')
    },
    dedupe: ['react', 'react-dom']
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: {
      allow: fsAllow
    }
  },
  preview: {
    host: '127.0.0.1',
    port: 4174
  }
}))
