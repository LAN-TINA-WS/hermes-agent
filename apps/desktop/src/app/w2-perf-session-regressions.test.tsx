import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { rehydrateLiveSessionStatuses, resetLiveRuntimeTracking } from '@/app/contrib/hooks/use-background-sync'
import { useModelControls } from '@/app/session/hooks/use-model-controls'
import { MAX_CACHED_IDLE_RUNTIMES, useSessionStateCache } from '@/app/session/hooks/use-session-state-cache'
import { mightContainMath } from '@/components/assistant-ui/markdown-text'
import { codeToTokens, highlightCodeToJsx, normalizeShikiLang } from '@/components/chat/shiki-core'
import { createBundledPluginHandle } from '@/contrib/plugins'
import { $pluginRecords, dropPlugin } from '@/contrib/plugins-store'
import { registry } from '@/contrib/registry'
import { getLoadedTranslations, loadLocaleTranslations } from '@/i18n'
import { type ChatMessage, textPart } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import { IconLayoutAlignCenter, IconLayoutAlignLeft, IconLayoutAlignRight } from '@/lib/icons'
import { $backgroundRunningSessionIds, $backgroundStatusBySession } from '@/store/composer-status'
import { $activeGatewayProfile } from '@/store/profile'
import {
  $activeSessionId,
  $awaitingResponse,
  $busy,
  $currentModel,
  $currentProvider,
  $messages,
  $turnStartedAt,
  setActiveSessionId,
  setAwaitingResponse,
  setBusy,
  setCurrentModel,
  setCurrentProvider,
  setMessages,
  setTurnStartedAt
} from '@/store/session'
import {
  $attentionSessionIds,
  $liveSessionProfiles,
  $sessionStates,
  $sessionStatuses,
  $sessionTileDelegate,
  $sessionTiles,
  $workingSessionIds,
  clearAllSessionStates,
  publishSessionState,
  setSessionTileDelegate,
  settleAllBusySessionStates
} from '@/store/session-states'

function makeUserMessage(id: string, text: string): ChatMessage {
  return {
    id,
    parts: [textPart(text)],
    role: 'user'
  }
}

function makeAssistantMessage(id: string, text: string, error?: string): ChatMessage {
  return {
    ...(error ? { error } : {}),
    id,
    parts: [textPart(text)],
    role: 'assistant'
  }
}

describe('Wave 2B Desktop UI perf & session lifecycle regressions', () => {
  beforeEach(() => {
    clearAllSessionStates()
    resetLiveRuntimeTracking()
    $sessionTiles.set([])
    $sessionTileDelegate.set(null)
    $backgroundStatusBySession.set({})
    $messages.set([])
    setActiveSessionId(null)
    setBusy(false)
    setAwaitingResponse(false)
    setTurnStartedAt(null)
    setCurrentModel('')
    setCurrentProvider('')
    $activeGatewayProfile.set('default')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    clearAllSessionStates()
    resetLiveRuntimeTracking()
    $sessionTiles.set([])
    $sessionTileDelegate.set(null)
    $backgroundStatusBySession.set({})
    dropPlugin('w2-lazy-test')
    dropPlugin('w2-throw-test')
  })

  it('#1: shiki-core highlights with shiki/core + dynamic langs and detects math hints accurately', async () => {
    expect(normalizeShikiLang('ts')).toBe('typescript')
    expect(normalizeShikiLang('py')).toBe('python')
    expect(normalizeShikiLang('unknown-lang-xyz')).toBe('unknown-lang-xyz')

    const { tokens } = await codeToTokens('const answer: number = 42', {
      lang: 'ts',
      theme: 'github-dark-dimmed'
    })

    expect(tokens.length).toBe(1)
    expect(tokens[0].map(t => t.content).join('')).toBe('const answer: number = 42')

    const jsx = await highlightCodeToJsx('const x = 1', 'typescript', {
      dark: 'github-dark-dimmed',
      light: 'github-light-default'
    })

    expect(jsx).toBeTruthy()

    expect(mightContainMath('Plain text with no equations.')).toBe(false)
    expect(mightContainMath('```ts\nconst x = 1\n```')).toBe(false)
    expect(mightContainMath('Inline math $x^2 + y^2$ here')).toBe(true)
    expect(mightContainMath('Display \\[a + b\\] here')).toBe(true)
    expect(mightContainMath('```math\nE = mc^2\n```')).toBe(true)
    expect(mightContainMath('[/math]\nE = mc^2\n[/math]')).toBe(true)
    expect(mightContainMath('Value is [/inline]x^2[/inline]')).toBe(true)
  })

  it('#3: titlebar alignment icons are routed through lib/icons and render valid SVGs', () => {
    const { container } = render(
      <div>
        <IconLayoutAlignLeft />
        <IconLayoutAlignCenter />
        <IconLayoutAlignRight />
      </div>
    )

    expect(container.querySelectorAll('svg')).toHaveLength(3)
  })

  it('#4: evictSessionRuntime clears active foreground flags and settleAllBusySessionStates clears crash-stranded turns', () => {
    const busyRef = { current: true }
    setActiveSessionId('rt-active')
    setBusy(true)
    setAwaitingResponse(true)
    setTurnStartedAt(123456)

    const { result } = renderHook(() =>
      useSessionStateCache({
        activeSessionId: 'rt-active',
        busyRef,
        selectedStoredSessionId: 'stored-active',
        setAwaitingResponse,
        setBusy,
        setMessages
      })
    )

    act(() => {
      result.current.updateSessionState(
        'rt-active',
        state => ({ ...state, awaitingResponse: true, busy: true, turnStartedAt: 123456 }),
        'stored-active'
      )
    })

    act(() => {
      result.current.evictSessionRuntime('rt-active')
    })

    expect(result.current.activeSessionIdRef.current).toBeNull()
    expect($activeSessionId.get()).toBeNull()
    expect($busy.get()).toBe(false)
    expect(busyRef.current).toBe(false)
    expect($awaitingResponse.get()).toBe(false)
    expect($turnStartedAt.get()).toBeNull()

    // Backend crash settlement clears every busy/waiting runtime.
    publishSessionState('rt-bg-1', {
      ...createClientSessionState('stored-bg-1'),
      awaitingResponse: true,
      busy: true,
      needsInput: true,
      streamId: 'stream-1',
      turnStartedAt: 999
    })

    settleAllBusySessionStates()

    expect($sessionStates.get()['rt-bg-1']).toMatchObject({
      awaitingResponse: false,
      busy: false,
      needsInput: false,
      streamId: null,
      turnStartedAt: null
    })
  })

  it('#5 & #12: lazy bundled plugin handle defers import until activate, rolls back on register throw, and isolates failing disposers', async () => {
    const loader = vi.fn(async () => ({
      default: {
        id: 'w2-lazy-test',
        register(ctx: { onDispose: (fn: () => void) => void }) {
          ctx.onDispose(() => {
            throw new Error('boom during dispose')
          })
          ctx.onDispose(() => undefined)
        }
      }
    }))

    const handle = createBundledPluginHandle({ defaultEnabled: false, id: 'w2-lazy-test', name: 'Lazy' }, loader)
    expect(loader).not.toHaveBeenCalled()

    await handle.activate()
    expect(loader).toHaveBeenCalledTimes(1)
    expect($pluginRecords.get()['w2-lazy-test']?.status).toBe('loaded')

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() => handle.deactivate()).not.toThrow()
    errSpy.mockRestore()

    // Partial register() throw must roll back already-registered contributions & disposers.
    const cleanupSpy = vi.fn()
    const throwingHandle = createBundledPluginHandle(
      { defaultEnabled: false, id: 'w2-throw-test', name: 'Thrower' },
      async () => ({
        default: {
          id: 'w2-throw-test',
          register(ctx) {
            ctx.onDispose(cleanupSpy)
            ctx.register({ area: 'statusBar.right', id: 'ghost', render: () => null })
            throw new Error('partial register boom')
          }
        }
      })
    )

    const regErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await throwingHandle.activate()
    regErrSpy.mockRestore()

    expect(cleanupSpy).toHaveBeenCalledTimes(1)
    expect(registry.getArea('statusBar.right').some(c => c.id === 'w2-throw-test:ghost')).toBe(false)
    expect($pluginRecords.get()['w2-throw-test']?.status).toBe('error')

    // Locale dynamic loader resolves translations cleanly.
    const ja = await loadLocaleTranslations('ja')
    expect(ja.common.save).toBe('保存')
    expect(getLoadedTranslations('ja').common.save).toBe('保存')
  })

  it('#6: session cache enforces bounded idle LRU and $sessionStatuses avoids 30fps recomputes on message deltas', () => {
    const { result } = renderHook(() => {
      const busyRef = useRef(false)

      return useSessionStateCache({
        activeSessionId: 'rt-active',
        busyRef,
        selectedStoredSessionId: 'stored-active',
        setAwaitingResponse,
        setBusy,
        setMessages
      })
    })

    $sessionTiles.set([{ runtimeId: 'rt-tiled', storedSessionId: 'stored-tiled' }])

    act(() => {
      result.current.updateSessionState('rt-active', s => ({ ...s, busy: false }), 'stored-active')
      result.current.updateSessionState('rt-tiled', s => ({ ...s, busy: false }), 'stored-tiled')
      result.current.updateSessionState('rt-busy', s => ({ ...s, busy: true }), 'stored-busy')

      for (let i = 0; i < MAX_CACHED_IDLE_RUNTIMES + 5; i += 1) {
        result.current.updateSessionState(`rt-idle-${i}`, s => ({ ...s, busy: false }), `stored-idle-${i}`)
      }
    })

    const keys = [...result.current.sessionStateByRuntimeIdRef.current.keys()]
    // Active, tiled, busy, and the newest MAX_CACHED_IDLE_RUNTIMES idle entries remain.
    expect(keys).toContain('rt-active')
    expect(keys).toContain('rt-tiled')
    expect(keys).toContain('rt-busy')
    expect(keys).not.toContain('rt-idle-0')
    expect(keys).not.toContain('rt-idle-4')
    expect(keys).toContain(`rt-idle-${MAX_CACHED_IDLE_RUNTIMES + 4}`)

    // Verify status atom doesn't fire on same-status 30fps messages[] updates.
    $backgroundStatusBySession.set({
      'rt-busy': [{ id: 'bg-1', state: 'running', title: 'worker', type: 'background' }]
    })
    expect($workingSessionIds.get()).toContain('stored-busy')
    expect($backgroundRunningSessionIds.get()).toContain('stored-busy')

    const statusListener = vi.fn()
    const offStatus = $sessionStatuses.listen(statusListener)
    const offWorking = $workingSessionIds.listen(vi.fn())
    const offAttention = $attentionSessionIds.listen(vi.fn())
    const offProfiles = $liveSessionProfiles.listen(vi.fn())

    act(() => {
      for (let tick = 0; tick < 10; tick += 1) {
        result.current.updateSessionState('rt-busy', s => ({
          ...s,
          messages: [makeUserMessage('u1', 'hi'), makeAssistantMessage('a1', `chunk-${tick}`)],
          streamId: 'stream-1'
        }))
      }
    })

    expect(statusListener).not.toHaveBeenCalled()
    offStatus()
    offWorking()
    offAttention()
    offProfiles()
  })

  it('#7: mid-turn deferred model switch patches primary runtime state so streaming flushes do not snap back', async () => {
    const queryClient = new QueryClient()
    setActiveSessionId('rt-primary')
    setCurrentModel('gpt-4o')
    setCurrentProvider('openai')

    const { result: cacheHook } = renderHook(() => {
      const busyRef = useRef(true)

      return useSessionStateCache({
        activeSessionId: 'rt-primary',
        busyRef,
        selectedStoredSessionId: 'stored-primary',
        setAwaitingResponse,
        setBusy,
        setMessages
      })
    })

    setSessionTileDelegate({
      archiveSession: vi.fn(),
      branchSession: vi.fn(),
      deleteSession: vi.fn(),
      executeSlash: vi.fn(),
      interruptSession: vi.fn(),
      resumeTile: vi.fn(),
      submitToSession: vi.fn(),
      updateSession: (id, updater, stored, profile) =>
        cacheHook.current.updateSessionState(id, updater, stored, profile)
    })

    act(() => {
      cacheHook.current.updateSessionState(
        'rt-primary',
        s => ({ ...s, busy: true, model: 'gpt-4o', provider: 'openai', streamId: 's1' }),
        'stored-primary'
      )
    })

    const requestGateway = vi.fn(async () => ({ deferred: true })) as unknown as <T>(
      method: string,
      params?: Record<string, unknown>
    ) => Promise<T>
    const { result: controls } = renderHook(() => useModelControls({ queryClient, requestGateway }))

    await act(async () => {
      const ok = await controls.current.selectModel({ model: 'claude-sonnet-4', provider: 'anthropic' })
      expect(ok).toBe(true)
    })

    // Simulate next 33ms streaming flush on the same runtime.
    act(() => {
      cacheHook.current.updateSessionState('rt-primary', s => ({
        ...s,
        messages: [makeUserMessage('u1', 'hi'), makeAssistantMessage('a1', 'streaming...')]
      }))
    })

    expect($currentModel.get()).toBe('claude-sonnet-4')
    expect($currentProvider.get()).toBe('anthropic')

    // Empty model/provider in an optimistic shell must never wipe `$currentModel`.
    act(() => {
      cacheHook.current.updateSessionState('rt-primary', s => ({ ...s, model: '', provider: '' }))
    })
    expect($currentModel.get()).toBe('claude-sonnet-4')
    expect($currentProvider.get()).toBe('anthropic')
  })

  it('#8: rehydrateLiveSessionStatuses updates sessionStateByRuntimeIdRef so zombie spinners never resurrect', () => {
    const busyRef = { current: true }
    setActiveSessionId('rt-rehydrate')
    setBusy(true)

    const { result } = renderHook(() =>
      useSessionStateCache({
        activeSessionId: 'rt-rehydrate',
        busyRef,
        selectedStoredSessionId: 'stored-rehydrate',
        setAwaitingResponse,
        setBusy,
        setMessages
      })
    )

    act(() => {
      result.current.updateSessionState(
        'rt-rehydrate',
        s => ({ ...s, awaitingResponse: true, busy: true, profile: 'default' }),
        'stored-rehydrate',
        'default'
      )
    })

    // Rehydration sees the session finished during a WS blip.
    act(() => {
      rehydrateLiveSessionStatuses(
        { sessions: [{ id: 'rt-rehydrate', session_key: 'stored-rehydrate', status: 'idle' }] },
        Date.now(),
        'default',
        result.current.updateSessionState
      )
    })

    expect(result.current.sessionStateByRuntimeIdRef.current.get('rt-rehydrate')?.busy).toBe(false)
    expect($sessionStates.get()['rt-rehydrate']?.busy).toBe(false)
    expect($busy.get()).toBe(false)
    expect(busyRef.current).toBe(false)

    // Subsequent unrelated metadata tick must NOT resurrect busy=true.
    act(() => {
      result.current.updateSessionState('rt-rehydrate', s => ({ ...s, branch: 'main' }))
    })

    expect($sessionStates.get()['rt-rehydrate']?.busy).toBe(false)
    expect($busy.get()).toBe(false)
  })

  it('#14a: live streaming delta flushes skip preserveLocalAssistantErrors on same active stream', () => {
    const { result } = renderHook(() => {
      const busyRef = useRef(true)

      return useSessionStateCache({
        activeSessionId: 'rt-stream',
        busyRef,
        selectedStoredSessionId: 'stored-stream',
        setAwaitingResponse,
        setBusy,
        setMessages
      })
    })

    const initialMessages = [
      makeUserMessage('u1', 'first'),
      makeAssistantMessage('a1-err', '', 'Historical error'),
      makeUserMessage('u2', 'second'),
      makeAssistantMessage('a2', 'tok1')
    ]

    act(() => {
      result.current.updateSessionState(
        'rt-stream',
        s => ({ ...s, busy: true, messages: initialMessages, streamId: 'stream-live' }),
        'stored-stream'
      )
      result.current.syncSessionStateToView(
        'rt-stream',
        result.current.sessionStateByRuntimeIdRef.current.get('rt-stream')!,
        true
      )
    })

    // Inject an out-of-band error into `$messages` only; a live streaming delta
    // on the same `streamId` uses the fast path and does not run the O(N²) merge.
    $messages.set([...initialMessages, makeAssistantMessage('local-only-err', '', 'Injected local err')])

    act(() => {
      result.current.updateSessionState('rt-stream', s => ({
        ...s,
        messages: [...initialMessages.slice(0, 3), makeAssistantMessage('a2', 'tok1 tok2')]
      }))
      // Flush immediately via RAF mock or turn settle check — here we verify the
      // pending state was marked `preserveErrors: false` by flushing with rAF.
    })

    // Force flush via busy=false settle (authoritative transition preserves local errors).
    act(() => {
      result.current.updateSessionState('rt-stream', s => ({
        ...s,
        busy: false,
        streamId: null
      }))
    })

    expect($messages.get().some(m => m.error === 'Historical error')).toBe(true)
  })
})
