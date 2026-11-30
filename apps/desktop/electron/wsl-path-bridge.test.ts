import assert from 'node:assert/strict'

import { test, vi } from 'vitest'

const execFileSyncMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', () => ({
  execFileSync: execFileSyncMock
}))

import {
  parseDefaultDistro,
  resolveLocalReadPath,
  resolvePickerDefaultPath,
  wslPosixToWindowsAccessible
} from './wsl-path-bridge'

test('parseDefaultDistro reads the first distro from clean utf-8 output', () => {
  assert.equal(parseDefaultDistro('Ubuntu\nDebian\n'), 'Ubuntu')
})

test('parseDefaultDistro survives UTF-16LE NUL bytes older wsl.exe leaves in (WSL#4607)', () => {
  // `wsl.exe -l -q` emits UTF-16LE without a BOM on builds that ignore
  // WSL_UTF8; decoded as utf8 that reads as NUL-interleaved text.
  const utf16ish = '\0U\0b\0u\0n\0t\0u\0\r\0\n\0D\0e\0b\0i\0a\0n\0'
  assert.equal(parseDefaultDistro(utf16ish), 'Ubuntu')
})

test('parseDefaultDistro strips the default-marker and blank lines', () => {
  assert.equal(parseDefaultDistro('\n* Ubuntu\nDebian\n'), 'Ubuntu')
  assert.equal(parseDefaultDistro('   \n\n'), null)
})

test('wslPosixToWindowsAccessible maps a drvfs mount to its Windows drive', () => {
  assert.equal(wslPosixToWindowsAccessible('/mnt/c/Users/alex', 'Ubuntu'), 'C:\\Users\\alex')
  assert.equal(wslPosixToWindowsAccessible('/mnt/d', 'Ubuntu'), 'D:\\')
})

test('wslPosixToWindowsAccessible maps an in-distro POSIX path to a UNC share', () => {
  assert.equal(wslPosixToWindowsAccessible('/home/alex/proj', 'Ubuntu'), '\\\\wsl.localhost\\Ubuntu\\home\\alex\\proj')
})

test('wslPosixToWindowsAccessible leaves non-absolute / already-Windows paths alone', () => {
  assert.equal(wslPosixToWindowsAccessible('C:\\Users\\alex', 'Ubuntu'), 'C:\\Users\\alex')
  assert.equal(wslPosixToWindowsAccessible('relative/dir', 'Ubuntu'), 'relative/dir')
})

test('resolvePickerDefaultPath bridges a WSL cwd but passes Windows paths and empties through', () => {
  assert.equal(resolvePickerDefaultPath('/home/alex', 'Ubuntu'), '\\\\wsl.localhost\\Ubuntu\\home\\alex')
  assert.equal(resolvePickerDefaultPath('C:\\proj', 'Ubuntu'), 'C:\\proj')
  assert.equal(resolvePickerDefaultPath(undefined, 'Ubuntu'), undefined)
})

test('normal Windows paths never spawn wsl.exe eagerly', () => {
  execFileSyncMock.mockClear()

  assert.equal(resolveLocalReadPath('C:\\Users\\alex\\project'), 'C:\\Users\\alex\\project')
  assert.equal(resolveLocalReadPath(''), '')
  assert.equal(resolvePickerDefaultPath('C:\\Users\\alex\\project'), 'C:\\Users\\alex\\project')
  assert.equal(resolvePickerDefaultPath(undefined), undefined)
  assert.equal(wslPosixToWindowsAccessible('C:\\Users\\alex\\project'), 'C:\\Users\\alex\\project')
  assert.equal(wslPosixToWindowsAccessible('/mnt/c/Users/alex'), 'C:\\Users\\alex')
  assert.equal(execFileSyncMock.mock.calls.length, 0)
})

test('parseDefaultDistro strips UTF-8 BOM and replacement chars', () => {
  assert.equal(parseDefaultDistro('\uFEFF* Ubuntu\uFFFD\r\nDebian\r\n'), 'Ubuntu')
})

test('wslPosixToWindowsAccessible preserves explicit WSL UNC paths without double-prefixing and does not normalize arbitrary SMB UNC', () => {
  assert.equal(
    wslPosixToWindowsAccessible('//wsl.localhost/Ubuntu/home/alex/proj', 'Ubuntu'),
    '\\\\wsl.localhost\\Ubuntu\\home\\alex\\proj'
  )
  assert.equal(wslPosixToWindowsAccessible('//wsl$/Ubuntu/home/alex', 'Ubuntu'), '\\\\wsl$\\Ubuntu\\home\\alex')
  assert.equal(
    resolveLocalReadPath('//wsl.localhost/Ubuntu/home/alex/proj', 'Ubuntu'),
    '\\\\wsl.localhost\\Ubuntu\\home\\alex\\proj'
  )
  assert.equal(wslPosixToWindowsAccessible('//attacker.evil/share/file.txt', 'Ubuntu'), '//attacker.evil/share/file.txt')
  assert.equal(resolveLocalReadPath('//attacker.evil/share/file.txt', 'Ubuntu'), '//attacker.evil/share/file.txt')
  assert.equal(wslPosixToWindowsAccessible('//?/C:/Windows/System32', 'Ubuntu'), '//?/C:/Windows/System32')
})
