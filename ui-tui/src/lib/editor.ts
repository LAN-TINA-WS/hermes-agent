import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { withInkSuspended } from '@hermes/ink'

/**
 * Editor fallback chain when neither $VISUAL nor $EDITOR is set. Mirrors
 * prompt_toolkit's `Buffer.open_in_editor()` picker so the classic CLI and
 * the TUI launch the same editor on a given box.
 */
const FALLBACKS = ['editor', 'nano', 'pico', 'vi', 'emacs']

const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)

    return true
  } catch {
    return false
  }
}

const isExistingFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Tokenize an $VISUAL / $EDITOR command string into argv without treating
 * Windows path backslashes (`C:\Program Files\...`) as escape characters.
 */
export function tokenizeEditorCommand(command: string, platform: NodeJS.Platform = process.platform): string[] {
  const args: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  const isWin = platform === 'win32'

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }

      continue
    }

    if (quote === '"') {
      if (ch === '\\') {
        let slashes = 1

        while (command[i + slashes] === '\\') {
          slashes++
        }

        if (command[i + slashes] === '"') {
          current += '\\'.repeat(Math.floor(slashes / 2))

          if (slashes % 2 === 1) {
            current += '"'
            i += slashes
          } else {
            i += slashes - 1
          }
        } else {
          current += '\\'.repeat(slashes)
          i += slashes - 1
        }

        continue
      }

      if (ch === '"') {
        quote = null
      } else {
        current += ch
      }

      continue
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }

      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true

      continue
    }

    if (ch === '\\' && !isWin && i + 1 < command.length) {
      current += command[++i]!
      hasToken = true

      continue
    }

    current += ch
    hasToken = true
  }

  if (hasToken) {
    args.push(current)
  }

  return args
}

/**
 * Resolve the editor invocation argv (without the file argument).
 *
 *   1. $VISUAL / $EDITOR, quote-aware tokenized so `"C:\Program Files\...\Code.exe" --wait` works
 *   2. on POSIX: first FALLBACKS entry resolvable on $PATH
 *   3. on Windows: `notepad.exe`
 *   4. literal `['vi']` as the last-resort POSIX floor
 */
export const resolveEditor = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] => {
  const explicit = env.VISUAL?.trim() || env.EDITOR?.trim()

  if (explicit) {
    if (platform === 'win32' && !/["']/.test(explicit) && isExistingFile(explicit)) {
      return [explicit]
    }

    const tokens = tokenizeEditorCommand(explicit, platform)

    if (tokens.length > 0 && tokens[0]) {
      return tokens
    }
  }

  if (platform === 'win32') {
    return ['notepad.exe']
  }

  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const found = FALLBACKS.flatMap(name => dirs.map(d => join(d, name))).find(isExecutable)

  return [found ?? 'vi']
}

export interface OpenInEditorOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  spawn?: typeof spawnSync
  suspend?: typeof withInkSuspended
}

/** Suspend Ink, open ``initial`` in $EDITOR, return the edited text (throws on launch/exit error). */
export async function openInEditor(
  initial: string,
  suffix = '.txt',
  opts: OpenInEditorOptions = {}
): Promise<null | string> {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-edit-'))
  const file = join(dir, `edit${suffix}`)

  try {
    writeFileSync(file, initial)
    const [cmd, ...args] = resolveEditor(opts.env, opts.platform)
    const runSpawn = opts.spawn ?? spawnSync
    const runSuspended = opts.suspend ?? withInkSuspended
    let result: ReturnType<typeof spawnSync> | undefined

    await runSuspended(async () => {
      result = runSpawn(cmd!, [...args, file], { stdio: 'inherit' })
    })

    if (result?.error) {
      const code = (result.error as NodeJS.ErrnoException).code
      const detail = code === 'ENOENT' ? 'command not found' : result.error.message

      throw new Error(`could not launch editor "${cmd}": ${detail}`)
    }

    if (result?.signal) {
      throw new Error(`editor "${cmd}" terminated by signal ${result.signal}`)
    }

    if (result?.status !== 0) {
      throw new Error(`editor "${cmd}" exited with status ${result?.status ?? 'unknown'}`)
    }

    return readFileSync(file, 'utf8')
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}
