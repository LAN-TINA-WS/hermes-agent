import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { execFileNoThrow } from '../../packages/hermes-ink/src/utils/execFileNoThrow.js'

describe('execFileNoThrow EPIPE/EOF safety & windowsHide (TUI-05)', () => {
  afterEach(() => {
    vi.doUnmock('child_process')
    vi.doUnmock('../../packages/hermes-ink/src/utils/execFileNoThrow.js')
    vi.doUnmock('../../packages/hermes-ink/src/utils/env.js')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  it('does not crash with EPIPE/EOF when child exits early with large stdin payload (resolveOnExit: true)', async () => {
    const largePayload = 'x'.repeat(512 * 1024)
    const result = await execFileNoThrow(process.execPath, ['-e', 'process.exit(1)'], {
      input: largePayload,
      resolveOnExit: true,
      timeout: 5000
    })

    expect(result.code).toBe(1)
  })

  it('does not crash with EPIPE/EOF when child exits early with large stdin payload (resolveOnExit: false)', async () => {
    const largePayload = 'y'.repeat(512 * 1024)
    const result = await execFileNoThrow(process.execPath, ['-e', 'process.exit(2)'], {
      input: largePayload,
      resolveOnExit: false,
      timeout: 5000
    })

    expect(result.code).toBe(2)
  })

  it('passes windowsHide: true to child_process.spawn by default', async () => {
    vi.resetModules()
    const spawnCalls: Array<{ args: string[]; file: string; opts: Record<string, unknown> }> = []

    vi.doMock('child_process', () => ({
      spawn: (file: string, args: string[], opts: Record<string, unknown>) => {
        spawnCalls.push({ args, file, opts })
        const child = new EventEmitter() as EventEmitter & {
          kill: () => boolean
          stderr: PassThrough
          stdin: PassThrough
          stdout: PassThrough
        }
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        queueMicrotask(() => child.emit('close', 0, null))
        return child
      }
    }))

    const mod = await import('../../packages/hermes-ink/src/utils/execFileNoThrow.js')
    const res = await mod.execFileNoThrow('powershell', ['-NoProfile'], { input: 'hello' })

    expect(res.code).toBe(0)
    expect(spawnCalls).toHaveLength(1)
    expect(spawnCalls[0]?.opts.windowsHide).toBe(true)
  })
})

describe('hermes-ink osc.ts copyNative platform clipboard dispatch (TUI-05)', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const savedEnv: Record<string, string | undefined> = {}

  const ENV_KEYS = ['SSH_CONNECTION', 'TMUX', 'STY', 'HERMES_TUI_FORCE_OSC52', 'DISPLAY', 'WAYLAND_DISPLAY'] as const

  const setupOscMocks = async (platform: NodeJS.Platform, envOverrides: Record<string, string | undefined> = {}) => {
    vi.resetModules()
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = v
      }
    }

    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: platform
    })

    const execMock = vi.fn().mockResolvedValue({ code: 0, stderr: '', stdout: '' })

    vi.doMock('../../packages/hermes-ink/src/utils/execFileNoThrow.js', () => ({
      execFileNoThrow: execMock
    }))
    vi.doMock('../../packages/hermes-ink/src/utils/env.js', () => ({
      env: { terminal: 'xterm' },
      supportsOsc52Clipboard: () => false
    }))

    const oscMod = await import('../../packages/hermes-ink/src/ink/termio/osc.js')
    oscMod._resetLinuxCopyCache()

    return { execMock, oscMod }
  }

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = savedEnv[k]
      }
    }
    vi.doUnmock('../../packages/hermes-ink/src/utils/execFileNoThrow.js')
    vi.doUnmock('../../packages/hermes-ink/src/utils/env.js')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  it('uses UTF-8 PowerShell StreamReader stdin script instead of clip on win32', async () => {
    const { execMock, oscMod } = await setupOscMocks('win32', { HERMES_TUI_FORCE_OSC52: '0' })
    const text = '你好世界 🚀\r\nsecond line'

    const result = await oscMod.setClipboard(text)

    expect(result.success).toBe(true)
    expect(execMock).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = execMock.mock.calls[0] as [string, string[], Record<string, unknown>]
    expect(cmd).toBe('powershell')
    expect(cmd).not.toBe('clip')
    expect(args).toContain('-NoProfile')
    expect(args).toContain('-NonInteractive')
    expect(args).toContain('-Command')
    const script = args[args.length - 1] ?? ''
    expect(script).toContain('UTF8Encoding')
    expect(script).toContain('OpenStandardInput')
    expect(script).toContain('Set-Clipboard')
    expect(opts).toMatchObject({
      input: text,
      resolveOnExit: true,
      useCwd: false
    })
  })

  it('preserves pbcopy on darwin and native linux clipboard tools on non-win32 platforms', async () => {
    const darwin = await setupOscMocks('darwin', { HERMES_TUI_FORCE_OSC52: '0' })
    await darwin.oscMod.setClipboard('mac clipboard text')
    expect(darwin.execMock).toHaveBeenCalledWith(
      'pbcopy',
      [],
      expect.objectContaining({ input: 'mac clipboard text', resolveOnExit: true })
    )

    const linux = await setupOscMocks('linux', {
      HERMES_TUI_FORCE_OSC52: '0',
      WAYLAND_DISPLAY: 'wayland-0'
    })
    await linux.oscMod.setClipboard('linux clipboard text')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(linux.execMock).toHaveBeenCalledWith(
      'wl-copy',
      [],
      expect.objectContaining({ input: 'linux clipboard text', resolveOnExit: true })
    )
  })
})
