import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HERMES_CONFIG_KEY, setHermesConfigCache } from '@/app/hooks/use-config-record'
import { TerminalFontSetting } from '@/app/settings/terminal-font-setting'
import { scanImportSpecifiers, unloadRuntimePlugin, unsupportedImports } from '@/contrib/runtime-loader'
import { pluginSocket, setApiRequestProfile } from '@/hermes'
import { type I18nConfigClient, I18nProvider, useI18n } from '@/i18n'
import { queryClient } from '@/lib/query-client'
import { $autoSpeakReplies, setAutoSpeakReplies } from '@/store/voice-prefs'

describe('Wave 2B settings, plugin loader, and pluginSocket regressions (#11, #12)', () => {
  beforeEach(() => {
    queryClient.clear()
    setApiRequestProfile(null)
    $autoSpeakReplies.set(false)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    setApiRequestProfile(null)
    delete (window as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('#11a: setAutoSpeakReplies updates and invalidates HERMES_CONFIG_KEY', async () => {
    const api = vi.fn(async (req: { method?: string; path: string }) => {
      if (req.method === 'PUT') {
        return { ok: true }
      }

      return { display: { language: 'en' }, voice: { auto_tts: false } }
    })

    ;(window as unknown as { hermesDesktop: unknown }).hermesDesktop = { api }
    setHermesConfigCache({ display: { language: 'en' }, voice: { auto_tts: false } })
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    await setAutoSpeakReplies(true)

    expect($autoSpeakReplies.get()).toBe(true)
    expect(queryClient.getQueryData(HERMES_CONFIG_KEY)).toEqual({
      display: { language: 'en' },
      voice: { auto_tts: true }
    })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: HERMES_CONFIG_KEY })
  })

  it('#11b: I18nProvider setLocale monotonic sequence guard prevents stale slow switch from overwriting newer locale', async () => {
    let resolveFirstSave!: (val: { ok: boolean }) => void
    let resolveSecondSave!: (val: { ok: boolean }) => void
    let saveCall = 0

    const configClient: I18nConfigClient = {
      getConfig: vi.fn().mockResolvedValue({ display: { language: 'en' } }),
      saveConfig: vi.fn(() => {
        saveCall += 1

        if (saveCall === 1) {
          return new Promise<{ ok: boolean }>(resolve => {
            resolveFirstSave = resolve
          })
        }

        return new Promise<{ ok: boolean }>(resolve => {
          resolveSecondSave = resolve
        })
      })
    }

    function Switcher() {
      const { locale, setLocale } = useI18n()

      return (
        <div>
          <span data-testid="loc">{locale}</span>
          <button onClick={() => void setLocale('zh').catch(() => undefined)} type="button">
            zh
          </button>
          <button onClick={() => void setLocale('ja').catch(() => undefined)} type="button">
            ja
          </button>
        </div>
      )
    }

    render(
      <I18nProvider configClient={configClient}>
        <Switcher />
      </I18nProvider>
    )

    await waitFor(() => expect(configClient.getConfig).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'zh' }))
    await waitFor(() => expect(saveCall).toBe(1))

    fireEvent.click(screen.getByRole('button', { name: 'ja' }))
    await waitFor(() => expect(saveCall).toBe(2))

    // First (stale) save fails AFTER second save already superseded it -> must NOT roll back 'ja' to 'en'!
    await act(async () => {
      resolveFirstSave({ ok: false })
      await Promise.resolve()
    })

    expect(screen.getByTestId('loc').textContent).toBe('ja')

    await act(async () => {
      resolveSecondSave({ ok: true })
      await Promise.resolve()
    })

    expect(screen.getByTestId('loc').textContent).toBe('ja')
  })

  it('#11c: TerminalFontSetting flushes pending debounced save on unmount', async () => {
    vi.useFakeTimers()
    const api = vi.fn(async (req: { method?: string; path: string }) => {
      if (req.method === 'PUT') {
        return { ok: true }
      }

      return { terminal: { font_family: '' } }
    })

    ;(window as unknown as { hermesDesktop: unknown }).hermesDesktop = { api }
    setHermesConfigCache({ terminal: { font_family: '' } })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(HERMES_CONFIG_KEY, { terminal: { font_family: '' } })

    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <I18nProvider configClient={null}>
          <TerminalFontSetting />
        </I18nProvider>
      </QueryClientProvider>
    )

    const input = screen.getByLabelText('Terminal Font')
    fireEvent.change(input, { target: { value: 'JetBrains Mono' } })

    // Unmount BEFORE the 550ms debounce timer fires -> must flush immediately.
    unmount()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const putCall = api.mock.calls.find(call => call[0]?.method === 'PUT')
    expect(putCall).toBeDefined()
  })

  it('#12a: scanImportSpecifiers ignores comments, strings, templates, and regexes while catching real imports', () => {
    const source = [
      `// import 'evil-comment-pkg'`,
      `/* export { x } from 'block-comment-pkg' */`,
      `import { host } from '@hermes/plugin-sdk'`,
      `const label = "loaded from 'desktop' and import('fake')"`,
      `const tpl = \`hello from 'desktop-template' \${1 + 2} import 'nope'\``,
      `const re = /from 'regex-pkg'/g`,
      `const obj = { from: (x) => x }; obj.from('prop-call')`
    ].join('\n')

    expect(scanImportSpecifiers(source).map(s => s.spec)).toEqual(['@hermes/plugin-sdk'])
    expect(unsupportedImports(source)).toEqual([])

    const badSource = `import foo from 'lodash-unsupported'\nconst ok = "from 'desktop'"`
    expect(unsupportedImports(badSource)).toEqual(['lodash-unsupported'])
    expect(() => unloadRuntimePlugin('non-existent')).not.toThrow()
  })

  it('#12b: pluginSocket passes _apiProfile to getConnection, resets attempt in onopen, and clears reconnect timer on dispose', async () => {
    vi.useFakeTimers()
    const sockets: Array<{
      close: ReturnType<typeof vi.fn>
      onclose: (() => void) | null
      onmessage: ((e: { data: string }) => void) | null
      onopen: (() => void) | null
      url: string
    }> = []

    class FakeWebSocket {
      close = vi.fn()
      onclose: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onopen: (() => void) | null = null
      url: string

      constructor(url: string) {
        this.url = url
        sockets.push(this)
      }
    }

    vi.stubGlobal('WebSocket', FakeWebSocket)

    const getConnection = vi.fn(async () => ({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:9111',
      token: 'secret-tok'
    }))

    ;(window as unknown as { hermesDesktop: unknown }).hermesDesktop = { getConnection }

    setApiRequestProfile('work-profile')
    const dispose = pluginSocket('kanban', '/events', vi.fn())

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(getConnection).toHaveBeenCalledWith('work-profile')
    expect(sockets).toHaveLength(1)

    // Open -> close schedules reconnect; disposing cancels the pending timer.
    sockets[0].onopen?.()
    sockets[0].onclose?.()
    dispose()

    await act(async () => {
      vi.advanceTimersByTime(60_000)
      await Promise.resolve()
    })

    expect(sockets).toHaveLength(1)
  })
})
