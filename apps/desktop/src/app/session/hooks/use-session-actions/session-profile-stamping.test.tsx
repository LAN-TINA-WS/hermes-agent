import { cleanup, render, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getSession, getSessionMessages } from '@/hermes'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $activeGatewayProfile, $newChatProfile } from '@/store/profile'
import { $sessions, setActiveSessionId, setSelectedStoredSessionId, setSessions } from '@/store/session'
import { $sessionTiles } from '@/store/session-states'

import type { ClientSessionState } from '../../../types'

import { useSessionActions } from './index'

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSession: vi.fn(),
  getSessionMessages: vi.fn(async () => ({ messages: [], session_id: 's-1' })),
  listAllProfileSessions: vi.fn(async () => ({ sessions: [] })),
  setApiRequestProfile: vi.fn()
}))

vi.mock('@/store/profile', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureGatewayProfile: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@/components/pane-shell/tree/store', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  noteActiveTreeGroup: vi.fn(),
  revealTreePane: vi.fn()
}))

function mountSessionActions(requestGateway: <T>(method: string, params?: Record<string, unknown>) => Promise<T>) {
  const sessionStateByRuntimeIdRef: MutableRefObject<Map<string, ClientSessionState>> = { current: new Map() }
  const runtimeIdByStoredSessionIdRef: MutableRefObject<Map<string, string>> = { current: new Map() }
  const activeSessionIdRef: MutableRefObject<string | null> = { current: null }
  const selectedStoredSessionIdRef: MutableRefObject<string | null> = { current: null }
  const busyRef = { current: false }
  const creatingSessionRef = { current: false }

  let actions!: ReturnType<typeof useSessionActions>

  function Harness() {
    const hook = useSessionActions({
      activeSessionId: null,
      activeSessionIdRef,
      busyRef,
      creatingSessionRef,
      ensureSessionState: (sessionId, storedSessionId, profile) => {
        const existing = sessionStateByRuntimeIdRef.current.get(sessionId)

        if (existing) {
          const next = profile && existing.profile !== profile ? { ...existing, profile } : existing
          sessionStateByRuntimeIdRef.current.set(sessionId, next)

          return next
        }

        const created = createClientSessionState(storedSessionId ?? null, [], profile ?? undefined)
        sessionStateByRuntimeIdRef.current.set(sessionId, created)

        if (storedSessionId) {
          runtimeIdByStoredSessionIdRef.current.set(storedSessionId, sessionId)
        }

        return created
      },
      getRouteToken: () => 'tok',
      getRoutedStoredSessionId: () => null,
      navigate: vi.fn() as never,
      requestGateway,
      resetViewSync: vi.fn(),
      runtimeIdByStoredSessionIdRef,
      selectedStoredSessionId: null,
      selectedStoredSessionIdRef,
      sessionStateByRuntimeIdRef,
      syncSessionStateToView: vi.fn(),
      updateSessionState: (sessionId, updater, storedSessionId, profile) => {
        const current =
          sessionStateByRuntimeIdRef.current.get(sessionId) ??
          createClientSessionState(storedSessionId ?? null, [], profile ?? undefined)
        const withProfile = profile && current.profile !== profile ? { ...current, profile } : current
        const next = updater(withProfile)
        sessionStateByRuntimeIdRef.current.set(sessionId, next)

        if (storedSessionId) {
          runtimeIdByStoredSessionIdRef.current.set(storedSessionId, sessionId)
        }

        return next
      }
    })

    useEffect(() => {
      actions = hook
    }, [hook])

    return null
  }

  render(<Harness />)

  return {
    getActions: () => actions,
    sessionStateByRuntimeIdRef
  }
}

describe('useSessionActions T5-P0-6 profile stamping', () => {
  beforeEach(() => {
    $activeGatewayProfile.set('work')
    $newChatProfile.set(null)
    setSessions([])
    $sessionTiles.set([])
    setActiveSessionId(null)
    setSelectedStoredSessionId(null)
  })

  afterEach(() => {
    cleanup()
    $activeGatewayProfile.set('default')
    $newChatProfile.set(null)
    setSessions([])
    $sessionTiles.set([])
    setActiveSessionId(null)
    setSelectedStoredSessionId(null)
    vi.restoreAllMocks()
  })

  it('stamps profile on createBackendSessionForSend and unlisted openNewSessionTile', async () => {
    $newChatProfile.set('personal')
    let seq = 0
    const requestGateway = vi.fn(async () => ({
      info: {},
      session_id: `rt-${++seq}`,
      stored_session_id: `stored-${seq}`
    }))

    const { getActions, sessionStateByRuntimeIdRef } = mountSessionActions(requestGateway as never)
    await waitFor(() => expect(getActions()).toBeDefined())

    const createdId = await getActions().createBackendSessionForSend('hello')
    expect(createdId).toBe('rt-1')
    expect(sessionStateByRuntimeIdRef.current.get('rt-1')?.profile).toBe('personal')

    await getActions().openNewSessionTile('right', { listed: false })
    expect(sessionStateByRuntimeIdRef.current.get('rt-2')?.profile).toBe('personal')
    expect($sessions.get().some(s => s.id === 'stored-2')).toBe(false)
  })

  it('stamps profile on resumeSession and forkBranch', async () => {
    vi.mocked(getSession).mockResolvedValue({
      id: 'stored-work',
      profile: 'work',
      message_count: 1
    } as never)
    vi.mocked(getSessionMessages).mockResolvedValue({
      messages: [{ content: 'hi', role: 'user', timestamp: 1 }],
      session_id: 'stored-work'
    } as never)

    const requestGateway = vi.fn(async (method: string) => {
      if (method === 'session.resume') {
        return {
          info: {},
          messages: [{ content: 'hi', role: 'user', timestamp: 1 }],
          resumed: 'stored-work',
          running: true,
          session_id: 'rt-resumed',
          session_key: 'stored-work'
        } as never
      }

      if (method === 'session.branch' || method === 'session.create') {
        return {
          info: {},
          session_id: 'rt-branch',
          stored_session_id: 'stored-branch'
        } as never
      }

      return {} as never
    })

    const { getActions, sessionStateByRuntimeIdRef } = mountSessionActions(requestGateway as never)
    await waitFor(() => expect(getActions()).toBeDefined())

    await getActions().resumeSession('stored-work', true)
    expect(sessionStateByRuntimeIdRef.current.get('rt-resumed')?.profile).toBe('work')

    await getActions().branchStoredSession('stored-work', 'work')
    expect(sessionStateByRuntimeIdRef.current.get('rt-branch')?.profile).toBe('work')
  })
})
