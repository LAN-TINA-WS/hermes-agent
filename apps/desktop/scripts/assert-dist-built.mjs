// Build-time guard: refuse to hand a half-built renderer to electron-builder.
//
// `npm run pack` / `npm run dist*` are `npm run build && npm run builder`.
// If the `build` step (tsc -b && vite build) fails but packaging proceeds
// anyway — a stale checkout that fails typecheck, an interrupted vite build,
// or npm not short-circuiting `&&` in some shells — electron-builder happily
// packages an app with an empty or missing `dist/`. The result launches but
// blank-pages with `ERR_FILE_NOT_FOUND` for dist/index.html, with no clue why.
//
// This runs at the tail of `build`, after vite build, so any packaging path
// inherits it. It fails loud and early instead of shipping a broken bundle.
// See issues #39484 (renderer blank page) and #41327 / #39472 (dashboard 404).

import { existsSync, readFileSync, statSync, readdirSync } from "fs"
import { dirname, join, resolve } from "path"
import { isMain } from "./utils.mjs"

function checkNonEmptyFile(filePath, label) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return { ok: false, error: `${label} is missing at ${filePath}` }
  }
  if (statSync(filePath).size === 0) {
    return { ok: false, error: `${label} is empty at ${filePath}` }
  }
  return null
}

// Pure check — returns { ok: true } or { ok: false, error: "..." }.
// Kept side-effect-free so it can be unit tested without spawning a process.
// When `options.requireFullBundle` is true (used by postbuild `main()`), also
// verifies Electron main/preload bundles, staged node-pty native package, and
// `build/install-stamp.json`.
export function checkDistBuilt(distDir, options = {}) {
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    return { ok: false, error: `no dist directory at ${distDir}` }
  }

  const indexErr = checkNonEmptyFile(join(distDir, "index.html"), "dist/index.html")
  if (indexErr) {
    return indexErr
  }

  // index.html alone isn't enough — vite emits hashed JS into dist/assets.
  // An index.html with no script bundle still blank-pages.
  const assetsDir = join(distDir, "assets")
  const hasAssets =
    existsSync(assetsDir) &&
    statSync(assetsDir).isDirectory() &&
    readdirSync(assetsDir).some(name => name.endsWith(".js"))
  if (!hasAssets) {
    return { ok: false, error: `dist/assets has no built JS bundle (expected vite output under ${assetsDir})` }
  }

  if (options.requireFullBundle) {
    const desktopRoot = options.desktopRoot ? resolve(options.desktopRoot) : dirname(resolve(distDir))

    const requiredFiles = [
      [join(distDir, "electron-main.mjs"), "dist/electron-main.mjs"],
      [join(distDir, "electron-preload.js"), "dist/electron-preload.js"],
      [join(distDir, "node_modules", "node-pty", "package.json"), "dist/node_modules/node-pty/package.json"],
      [join(desktopRoot, "build", "install-stamp.json"), "build/install-stamp.json"]
    ]

    for (const [filePath, label] of requiredFiles) {
      const err = checkNonEmptyFile(filePath, label)
      if (err) {
        return err
      }
    }

    const stampPath = join(desktopRoot, "build", "install-stamp.json")
    try {
      const parsed = JSON.parse(readFileSync(stampPath, "utf8"))
      if (!parsed || typeof parsed !== "object" || typeof parsed.commit !== "string" || parsed.commit.length < 7) {
        return { ok: false, error: `build/install-stamp.json is invalid at ${stampPath}` }
      }
    } catch (error) {
      return {
        ok: false,
        error: `build/install-stamp.json is not valid JSON at ${stampPath}: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  return { ok: true }
}

export function checkDesktopBuildArtifacts(desktopRoot) {
  const resolvedRoot = resolve(desktopRoot)
  return checkDistBuilt(join(resolvedRoot, "dist"), {
    desktopRoot: resolvedRoot,
    requireFullBundle: true
  })
}

function main() {
  const desktopRoot = resolve(import.meta.dirname, "..")
  const result = checkDesktopBuildArtifacts(desktopRoot)

  if (!result.ok) {
    console.error(`\nassert-dist-built FAILED: ${result.error}`)
    console.error("  The desktop build output is missing or incomplete, so packaging")
    console.error("  would produce a broken app.")
    console.error("  Re-run the build and check the output above for the real failure:")
    console.error(`    cd ${desktopRoot} && npm run build\n`)
    process.exit(1)
  }

  console.log("assert-dist-built OK: dist/index.html + assets + electron main/preload + node-pty + install-stamp present")
}

if (isMain(import.meta.url)) {
  main()
}

export default { checkDesktopBuildArtifacts, checkDistBuilt }
