import type { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { openInEditor, resolveEditor, tokenizeEditorCommand } from './editor.js'

const exe = (dir: string, name: string): string => {
  const path = join(dir, name)

  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, 0o755)

  return path
}

describe('tokenizeEditorCommand', () => {
  it('preserves Windows double-quoted paths with spaces and backslashes', () => {
    expect(tokenizeEditorCommand('"C:\\Program Files\\Microsoft VS Code\\Code.exe" --wait', 'win32')).toEqual([
      'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      '--wait'
    ])
  })

  it('preserves Windows single-quoted and UNC paths', () => {
    expect(tokenizeEditorCommand("'C:\\Program Files\\Notepad++\\notepad++.exe' -multiInst", 'win32')).toEqual([
      'C:\\Program Files\\Notepad++\\notepad++.exe',
      '-multiInst'
    ])
    expect(tokenizeEditorCommand('"\\\\server\\share\\My Editor\\code.exe" --wait', 'win32')).toEqual([
      '\\\\server\\share\\My Editor\\code.exe',
      '--wait'
    ])
  })

  it('keeps unquoted Windows backslashes intact while honoring POSIX backslash escapes', () => {
    expect(tokenizeEditorCommand('C:\\Tools\\nvim\\nvim.exe --clean', 'win32')).toEqual([
      'C:\\Tools\\nvim\\nvim.exe',
      '--clean'
    ])
    expect(
      tokenizeEditorCommand('/Applications/Visual\\ Studio\\ Code.app/Contents/Resources/app/bin/code --wait', 'darwin')
    ).toEqual(['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', '--wait'])
  })

  it('handles embedded escaped quotes and concatenated quoted segments', () => {
    expect(tokenizeEditorCommand('code --wait --title="my \\"quoted\\" prompt"', 'win32')).toEqual([
      'code',
      '--wait',
      '--title=my "quoted" prompt'
    ])
    expect(tokenizeEditorCommand('"C:\\Program Files\\Editor\\\\" --wait', 'win32')).toEqual([
      'C:\\Program Files\\Editor\\',
      '--wait'
    ])
  })
})

describe('resolveEditor', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'editor-test-'))
  })

  it('honors $VISUAL above all else', () => {
    expect(resolveEditor({ EDITOR: 'vim', PATH: dir, VISUAL: 'helix' }, 'linux')).toEqual(['helix'])
  })

  it('falls back to $EDITOR when $VISUAL is unset or empty', () => {
    expect(resolveEditor({ EDITOR: 'nvim', PATH: dir }, 'linux')).toEqual(['nvim'])
    expect(resolveEditor({ EDITOR: 'nvim', PATH: dir, VISUAL: '   ' }, 'linux')).toEqual(['nvim'])
  })

  it('tokenizes editors with arguments and quoted Windows paths with spaces', () => {
    expect(resolveEditor({ EDITOR: 'code --wait', PATH: dir }, 'linux')).toEqual(['code', '--wait'])
    expect(resolveEditor({ PATH: dir, VISUAL: 'emacsclient -t' }, 'linux')).toEqual(['emacsclient', '-t'])
    expect(
      resolveEditor({ EDITOR: '"C:\\Program Files\\Microsoft VS Code\\Code.exe" --wait', PATH: dir }, 'win32')
    ).toEqual(['C:\\Program Files\\Microsoft VS Code\\Code.exe', '--wait'])
    expect(
      resolveEditor({ EDITOR: "'C:\\Program Files\\Microsoft VS Code\\Code.exe' --wait", PATH: dir }, 'win32')
    ).toEqual(['C:\\Program Files\\Microsoft VS Code\\Code.exe', '--wait'])
  })

  it('accepts an unquoted Windows path with spaces when it points to an existing file', () => {
    const spacedDir = mkdtempSync(join(tmpdir(), 'editor with spaces-'))
    const editorExe = join(spacedDir, 'Code.exe')
    writeFileSync(editorExe, '')

    expect(resolveEditor({ EDITOR: editorExe, PATH: dir }, 'win32')).toEqual([editorExe])
  })

  it('ignores whitespace-only or empty-quoted env vars', () => {
    const expected = exe(dir, 'editor')

    expect(resolveEditor({ EDITOR: '   ', PATH: dir, VISUAL: '' }, 'linux')).toEqual([expected])
    expect(resolveEditor({ EDITOR: '""', PATH: dir }, 'win32')).toEqual(['notepad.exe'])
  })

  it('prefers `editor` over nano over vi on $PATH', () => {
    exe(dir, 'nano')
    exe(dir, 'vi')
    const expected = exe(dir, 'editor')

    expect(resolveEditor({ PATH: dir }, 'linux')).toEqual([expected])
  })

  it('falls back to nano before vi when both exist', () => {
    exe(dir, 'vi')
    const expected = exe(dir, 'nano')

    expect(resolveEditor({ PATH: dir }, 'linux')).toEqual([expected])
  })

  it('returns ["vi"] when $PATH is empty on POSIX', () => {
    expect(resolveEditor({ PATH: '' }, 'linux')).toEqual(['vi'])
  })

  it('walks multi-entry $PATH', () => {
    const a = mkdtempSync(join(tmpdir(), 'editor-a-'))
    const b = mkdtempSync(join(tmpdir(), 'editor-b-'))
    const expected = exe(b, 'editor')

    expect(resolveEditor({ PATH: [a, b].join(delimiter) }, 'linux')).toEqual([expected])
  })

  it('uses notepad.exe on Windows when no env override', () => {
    expect(resolveEditor({ PATH: dir }, 'win32')).toEqual(['notepad.exe'])
  })
})

describe('openInEditor (R2-13)', () => {
  const passThroughSuspend = async <T>(fn: () => Promise<T>): Promise<T> => fn()

  it('invokes spawn with a single quoted Windows path argument plus flags and returns edited text', async () => {
    let tempFile = ''
    const spawn = vi.fn((cmd: string, args: readonly string[]) => {
      tempFile = args.at(-1)!
      writeFileSync(tempFile, 'updated prompt')

      return { error: undefined, pid: 1, signal: null, status: 0, stderr: null, stdout: null }
    }) as unknown as typeof spawnSync

    const edited = await openInEditor('initial draft', '.md', {
      env: { EDITOR: '"C:\\Program Files\\Microsoft VS Code\\Code.exe" --wait' },
      platform: 'win32',
      spawn,
      suspend: passThroughSuspend
    })

    expect(edited).toBe('updated prompt')
    expect(spawn).toHaveBeenCalledWith('C:\\Program Files\\Microsoft VS Code\\Code.exe', ['--wait', tempFile], {
      stdio: 'inherit'
    })
    expect(existsSync(dirname(tempFile))).toBe(false)
  })

  it('throws a clear error on ENOENT spawn failure and cleans up the temp directory', async () => {
    let tempFile = ''
    const enoent = Object.assign(new Error('spawnSync missing-editor ENOENT'), { code: 'ENOENT' })
    const spawn = vi.fn((_cmd: string, args: readonly string[]) => {
      tempFile = args.at(-1)!

      return { error: enoent, pid: 0, signal: null, status: null, stderr: null, stdout: null }
    }) as unknown as typeof spawnSync

    await expect(
      openInEditor('draft', '.md', {
        env: { EDITOR: '"C:\\Missing Path\\Editor.exe" --wait' },
        platform: 'win32',
        spawn,
        suspend: passThroughSuspend
      })
    ).rejects.toThrow('could not launch editor "C:\\Missing Path\\Editor.exe": command not found')

    expect(existsSync(dirname(tempFile))).toBe(false)
  })

  it('throws a clear error on non-zero exit status or signal termination', async () => {
    const failingSpawn = vi.fn(() => ({
      error: undefined,
      pid: 1,
      signal: null,
      status: 127,
      stderr: null,
      stdout: null
    })) as unknown as typeof spawnSync

    await expect(
      openInEditor('draft', '.md', {
        env: { EDITOR: 'bad-editor' },
        platform: 'linux',
        spawn: failingSpawn,
        suspend: passThroughSuspend
      })
    ).rejects.toThrow('editor "bad-editor" exited with status 127')

    const signaledSpawn = vi.fn(() => ({
      error: undefined,
      pid: 1,
      signal: 'SIGTERM',
      status: null,
      stderr: null,
      stdout: null
    })) as unknown as typeof spawnSync

    await expect(
      openInEditor('draft', '.md', {
        env: { EDITOR: 'killed-editor' },
        platform: 'linux',
        spawn: signaledSpawn,
        suspend: passThroughSuspend
      })
    ).rejects.toThrow('editor "killed-editor" terminated by signal SIGTERM')
  })
})
