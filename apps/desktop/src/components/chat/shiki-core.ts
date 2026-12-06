import { toJsxRuntime } from 'hast-util-to-jsx-runtime'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import {
  createHighlighterCore,
  type HighlighterCore,
  isSpecialLang,
  type LanguageInput,
  type ShikiTransformer,
  type ThemedToken
} from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

type LangLoader = () => Promise<{ default: LanguageInput }>

// Curated dynamic grammar loaders. Each language splits into its own lazy
// chunk and loads only when a code block or diff actually requests it, keeping
// the core Shiki chunk <400 KB instead of shipping all 347 grammars + 70 themes.
const CANONICAL_LANG_LOADERS: Record<string, LangLoader> = {
  astro: () => import('@shikijs/langs/astro'),
  bat: () => import('@shikijs/langs/bat'),
  c: () => import('@shikijs/langs/c'),
  clojure: () => import('@shikijs/langs/clojure'),
  cmake: () => import('@shikijs/langs/cmake'),
  cpp: () => import('@shikijs/langs/cpp'),
  csharp: () => import('@shikijs/langs/csharp'),
  css: () => import('@shikijs/langs/css'),
  csv: () => import('@shikijs/langs/csv'),
  dart: () => import('@shikijs/langs/dart'),
  diff: () => import('@shikijs/langs/diff'),
  docker: () => import('@shikijs/langs/docker'),
  dotenv: () => import('@shikijs/langs/dotenv'),
  elixir: () => import('@shikijs/langs/elixir'),
  fish: () => import('@shikijs/langs/fish'),
  go: () => import('@shikijs/langs/go'),
  graphql: () => import('@shikijs/langs/graphql'),
  groovy: () => import('@shikijs/langs/groovy'),
  haskell: () => import('@shikijs/langs/haskell'),
  hcl: () => import('@shikijs/langs/hcl'),
  html: () => import('@shikijs/langs/html'),
  http: () => import('@shikijs/langs/http'),
  ini: () => import('@shikijs/langs/ini'),
  java: () => import('@shikijs/langs/java'),
  javascript: () => import('@shikijs/langs/javascript'),
  json: () => import('@shikijs/langs/json'),
  json5: () => import('@shikijs/langs/json5'),
  jsonc: () => import('@shikijs/langs/jsonc'),
  jsx: () => import('@shikijs/langs/jsx'),
  julia: () => import('@shikijs/langs/julia'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  latex: () => import('@shikijs/langs/latex'),
  less: () => import('@shikijs/langs/less'),
  log: () => import('@shikijs/langs/log'),
  lua: () => import('@shikijs/langs/lua'),
  make: () => import('@shikijs/langs/make'),
  markdown: () => import('@shikijs/langs/markdown'),
  mdx: () => import('@shikijs/langs/mdx'),
  mermaid: () => import('@shikijs/langs/mermaid'),
  nginx: () => import('@shikijs/langs/nginx'),
  nix: () => import('@shikijs/langs/nix'),
  'objective-c': () => import('@shikijs/langs/objective-c'),
  ocaml: () => import('@shikijs/langs/ocaml'),
  perl: () => import('@shikijs/langs/perl'),
  php: () => import('@shikijs/langs/php'),
  powershell: () => import('@shikijs/langs/powershell'),
  prisma: () => import('@shikijs/langs/prisma'),
  proto: () => import('@shikijs/langs/proto'),
  python: () => import('@shikijs/langs/python'),
  r: () => import('@shikijs/langs/r'),
  regex: () => import('@shikijs/langs/regex'),
  ruby: () => import('@shikijs/langs/ruby'),
  rust: () => import('@shikijs/langs/rust'),
  sass: () => import('@shikijs/langs/sass'),
  scala: () => import('@shikijs/langs/scala'),
  scss: () => import('@shikijs/langs/scss'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  solidity: () => import('@shikijs/langs/solidity'),
  sql: () => import('@shikijs/langs/sql'),
  svelte: () => import('@shikijs/langs/svelte'),
  swift: () => import('@shikijs/langs/swift'),
  terraform: () => import('@shikijs/langs/terraform'),
  toml: () => import('@shikijs/langs/toml'),
  tsx: () => import('@shikijs/langs/tsx'),
  typescript: () => import('@shikijs/langs/typescript'),
  vue: () => import('@shikijs/langs/vue'),
  xml: () => import('@shikijs/langs/xml'),
  yaml: () => import('@shikijs/langs/yaml'),
  zig: () => import('@shikijs/langs/zig')
}

const LANG_ALIASES: Record<string, string> = {
  bash: 'shellscript',
  batch: 'bat',
  'c#': 'csharp',
  'c++': 'cpp',
  cc: 'cpp',
  cfg: 'ini',
  cjs: 'javascript',
  clj: 'clojure',
  cmd: 'bat',
  conf: 'ini',
  console: 'shellscript',
  cs: 'csharp',
  cxx: 'cpp',
  dockerfile: 'docker',
  env: 'dotenv',
  ex: 'elixir',
  exs: 'elixir',
  golang: 'go',
  gql: 'graphql',
  h: 'c',
  hpp: 'cpp',
  hs: 'haskell',
  htm: 'html',
  jl: 'julia',
  js: 'javascript',
  kt: 'kotlin',
  kts: 'kotlin',
  makefile: 'make',
  md: 'markdown',
  mjs: 'javascript',
  ml: 'ocaml',
  mmd: 'mermaid',
  mts: 'typescript',
  objc: 'objective-c',
  patch: 'diff',
  pl: 'perl',
  postgres: 'sql',
  postgresql: 'sql',
  protobuf: 'proto',
  ps: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  py: 'python',
  pyi: 'python',
  rb: 'ruby',
  regexp: 'regex',
  rs: 'rust',
  sh: 'shellscript',
  shell: 'shellscript',
  sol: 'solidity',
  sqlite: 'sql',
  svg: 'xml',
  tex: 'latex',
  tf: 'terraform',
  ts: 'typescript',
  yml: 'yaml',
  zsh: 'shellscript'
}

export function normalizeShikiLang(raw: string | undefined): string {
  const lower = (raw ?? '').trim().toLowerCase()

  if (!lower || isSpecialLang(lower)) {
    return 'plaintext'
  }

  return LANG_ALIASES[lower] ?? lower
}

let highlighterPromise: Promise<HighlighterCore> | null = null
const loadedLangPromises = new Map<string, Promise<boolean>>()

function getCoreHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('@shikijs/themes/github-dark-dimmed'),
      import('@shikijs/themes/github-light-default')
    ])
      .then(([darkTheme, lightTheme]) =>
        createHighlighterCore({
          engine: createJavaScriptRegexEngine({ forgiving: true }),
          langs: [],
          themes: [darkTheme.default, lightTheme.default]
        })
      )
      .catch(error => {
        highlighterPromise = null
        throw error
      })
  }

  return highlighterPromise
}

async function ensureLanguage(highlighter: HighlighterCore, rawLang: string | undefined): Promise<string> {
  const canonical = normalizeShikiLang(rawLang)

  if (canonical === 'plaintext' || isSpecialLang(canonical)) {
    return 'plaintext'
  }

  if (highlighter.getLoadedLanguages().includes(canonical)) {
    return canonical
  }

  const loader = CANONICAL_LANG_LOADERS[canonical]

  if (!loader) {
    return 'plaintext'
  }

  let inflight = loadedLangPromises.get(canonical)

  if (!inflight) {
    inflight = loader()
      .then(async mod => {
        await highlighter.loadLanguage(mod.default)

        return true
      })
      .catch(() => {
        loadedLangPromises.delete(canonical)

        return false
      })
    loadedLangPromises.set(canonical, inflight)
  }

  const ok = await inflight

  return ok && highlighter.getLoadedLanguages().includes(canonical) ? canonical : 'plaintext'
}

export type CoreShikiThemePair = {
  dark: string
  light: string
}

export interface CoreHighlightOptions {
  colorReplacements?: Record<string, Record<string, string>>
  defaultColor?: string | false
  delay?: number
  transformers?: ShikiTransformer[]
}

export async function codeToTokens(
  code: string,
  options: { lang: string; theme: string }
): Promise<{ tokens: ThemedToken[][] }> {
  const highlighter = await getCoreHighlighter()
  const lang = await ensureLanguage(highlighter, options.lang)

  return highlighter.codeToTokens(code, { lang, theme: options.theme })
}

export async function highlightCodeToJsx(
  code: string,
  language: string | undefined,
  theme: string | CoreShikiThemePair,
  options: Omit<CoreHighlightOptions, 'delay'> = {}
): Promise<ReactNode> {
  const highlighter = await getCoreHighlighter()
  const lang = await ensureLanguage(highlighter, language)

  const hast =
    typeof theme === 'string'
      ? highlighter.codeToHast(code, {
          colorReplacements: options.colorReplacements,
          lang,
          theme,
          transformers: options.transformers
        })
      : highlighter.codeToHast(code, {
          colorReplacements: options.colorReplacements,
          defaultColor: options.defaultColor,
          lang,
          themes: theme,
          transformers: options.transformers
        })

  return toJsxRuntime(hast, { Fragment, jsx, jsxs })
}

export function useCoreShikiHighlighter(
  code: string,
  language: string | undefined,
  theme: string | CoreShikiThemePair,
  options: CoreHighlightOptions = {}
): ReactNode | null {
  const [highlighted, setHighlighted] = useState<ReactNode | null>(null)
  const throttleRef = useRef<{ nextAllowedTime: number; timeoutId?: ReturnType<typeof setTimeout> }>({
    nextAllowedTime: 0
  })

  const { colorReplacements, defaultColor, delay, transformers } = options
  const themeKey = typeof theme === 'string' ? theme : `${theme.light}:${theme.dark}`

  useEffect(() => {
    let active = true

    const run = async () => {
      try {
        const output = await highlightCodeToJsx(code, language, theme, {
          colorReplacements,
          defaultColor,
          transformers
        })

        if (active) {
          setHighlighted(output)
        }
      } catch {
        // Leave fallback visible if highlighting fails for an unusual grammar.
      }
    }

    if (delay && delay > 0) {
      const now = Date.now()

      clearTimeout(throttleRef.current.timeoutId)
      const waitMs = Math.max(0, throttleRef.current.nextAllowedTime - now)
      throttleRef.current.timeoutId = setTimeout(() => {
        void run()
        throttleRef.current.nextAllowedTime = Date.now() + delay
      }, waitMs)
    } else {
      void run()
    }

    return () => {
      active = false
      clearTimeout(throttleRef.current.timeoutId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, language, themeKey, defaultColor, delay, colorReplacements, transformers])

  return highlighted
}
