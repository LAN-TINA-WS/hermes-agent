import { act, cleanup, render } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { $composerAttachments, type ComposerAttachment } from '@/store/composer'
import { $connection, $currentCwd, $messages, setActiveSessionId, setBusy } from '@/store/session'
import { $sessionStates, clearAllSessionStates, publishSessionState } from '@/store/session-states'

import { usePromptActions } from '.'

vi.mock('@/hermes', () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  getSession: vi.fn(),
  PROMPT_SUBMIT_REQUEST_TIMEOUT_MS: 1_800_000,
  setApiRequestProfile: vi.fn(),
  transcribeAudio: vi.fn()
}))

interface Handle {
  activeSessionIdRef: MutableRefObject<string | null>
  submitText: (text: string) => Promise<boolean>
}

function Harness({
  onReady,
  requestGateway
}: {
  onReady: (handle: Handle) => void
  requestGateway: ReturnType<typeof vi.fn>
}) {
  const activeSessionIdRef = useRef<string | null>('rt-old')
  const selectedStoredSessionIdRef = useRef<string | null>('stored-1')
  const busyRef = useRef(false)
  const runtimeIdByStoredSessionIdRef = useRef(new Map<string, string>([['stored-1', 'rt-old']]))
  const sessionStateByRuntimeIdRef = useRef(new Map([['rt-old', createClientSessionState('stored-1', [])]]))

  const actions = usePromptActions({
    activeSessionId: 'rt-old',
    activeSessionIdRef,
    branchCurrentSession: async () => true,
    busyRef,
    createBackendSessionForSend: vi.fn(async () => 'rt-new'),
    getRouteToken: () => '/sessions/stored-1',
    getRoutedStoredSessionId: () => 'stored-1',
    getRuntimeIdForStoredSession: sid => runtimeIdByStoredSessionIdRef.current.get(sid) ?? null,
    handleSkinCommand: () => '',
    openMemoryGraph: vi.fn(),
    refreshSessions: vi.fn(async () => undefined),
    requestGateway: requestGateway as unknown as <T>(
      method: string,
      params?: Record<string, unknown>,
      timeoutMs?: number
    ) => Promise<T>,
    resumeStoredSession: vi.fn(),
    selectedStoredSessionIdRef,
    startFreshSessionDraft: vi.fn(),
    sttEnabled: false,
    updateSessionState: (id, updater, stored) => {
      const prev = sessionStateByRuntimeIdRef.current.get(id) ?? createClientSessionState(stored ?? null, [])
      const next = updater(prev)
      sessionStateByRuntimeIdRef.current.set(id, next)
      publishSessionState(id, next)

      return next
    }
  })

  useEffect(() => {
    onReady({ activeSessionIdRef, submitText: actions.submitText })
  }, [actions.submitText, onReady])

  return null
}

describe('#9: attachment sync + prompt.submit share recovery and re-sync onto recoveredId', () => {
  beforeEach(() => {
    clearAllSessionStates()
    $composerAttachments.set([])
    $messages.set([])
    $connection.set({
      authMode: 'token',
      baseUrl: 'http://127.0.0.1:9000',
      mode: 'local',
      token: 't',
      wsUrl: 'ws://127.0.0.1:9000/ws'
    } as never)
    $currentCwd.set('/workspace')
    setActiveSessionId('rt-old')
    setBusy(false)
    publishSessionState('rt-old', createClientSessionState('stored-1', []))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    clearAllSessionStates()
    $composerAttachments.set([])
  })

  it('recovers when file.attach fails with session not found and re-attaches onto recoveredId', async () => {
    const attachment: ComposerAttachment = {
      id: 'att-1',
      kind: 'file',
      label: 'notes.txt',
      path: '/local/notes.txt'
    }

    $composerAttachments.set([attachment])

    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []

    const requestGateway = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })

      if (method === 'file.attach' && params?.session_id === 'rt-old') {
        throw new Error('Session not found: rt-old')
      }

      if (method === 'session.resume') {
        return { session_id: 'rt-recovered' }
      }

      if (method === 'file.attach' && params?.session_id === 'rt-recovered') {
        return { attached: true, ref_text: '@file:/workspace/.hermes/attachments/notes.txt' }
      }

      if (method === 'prompt.submit') {
        return { ok: true }
      }

      return {}
    })

    let handle!: Handle
    await act(async () => {
      render(<Harness onReady={h => (handle = h)} requestGateway={requestGateway} />)
    })

    // Ignore the mount-time eager drop upload so we assert only the submit pipeline.
    calls.length = 0

    let ok = false
    await act(async () => {
      ok = await handle.submitText('Please inspect this file')
    })

    expect(ok).toBe(true)
    expect(calls.map(c => `${c.method}:${c.params?.session_id}`)).toEqual([
      'file.attach:rt-old',
      'session.resume:stored-1',
      'file.attach:rt-recovered',
      'prompt.submit:rt-recovered'
    ])
    expect($sessionStates.get()['rt-recovered']).toBeDefined()
  })

  it('clears stale attachedSessionId and re-uploads staged files when prompt.submit recovers into a new runtime', async () => {
    // Already attached to rt-old before sleep/reap.
    $composerAttachments.set([
      {
        attachedSessionId: 'rt-old',
        id: 'att-2',
        kind: 'file',
        label: 'spec.md',
        path: '/local/spec.md',
        refText: '@file:/old/spec.md'
      }
    ])

    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []

    const requestGateway = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })

      if (method === 'prompt.submit' && params?.session_id === 'rt-old') {
        throw new Error('Session not found: rt-old')
      }

      if (method === 'session.resume') {
        return { session_id: 'rt-recovered-2' }
      }

      if (method === 'file.attach' && params?.session_id === 'rt-recovered-2') {
        return { attached: true, ref_text: '@file:/workspace/.hermes/attachments/spec.md' }
      }

      if (method === 'prompt.submit' && params?.session_id === 'rt-recovered-2') {
        return { ok: true }
      }

      return {}
    })

    let handle!: Handle
    await act(async () => {
      render(<Harness onReady={h => (handle = h)} requestGateway={requestGateway} />)
    })

    let ok = false
    await act(async () => {
      ok = await handle.submitText('Check spec')
    })

    expect(ok).toBe(true)
    expect(calls.map(c => `${c.method}:${c.params?.session_id}`)).toEqual([
      'prompt.submit:rt-old',
      'session.resume:stored-1',
      'file.attach:rt-recovered-2',
      'prompt.submit:rt-recovered-2'
    ])
  })
})
