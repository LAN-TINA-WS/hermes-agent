import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesModule from '@/hermes'
import { createClientSessionState } from '@/lib/chat-runtime'
import {
  clearAllPendingSessionModels,
  getPendingSessionModel,
  setPendingSessionModel
} from '@/store/pending-session-model'
import { setSessions } from '@/store/session'
import { sessionTileDelegate } from '@/store/session-states'
import type { SessionInfo } from '@/types/hermes'

import { useSessionTileDelegate } from './use-session-tile-delegate'

vi.mock('@/hermes', async importActual => ({
  ...(await importActual<typeof HermesModule>()),
  getSessionMessages: vi.fn(async () => ({ messages: [], session_id: '' }))
}))

const { getSessionMessages } = await import('@/hermes')

const row = (over: Partial<SessionInfo>): SessionInfo =>
  ({
    ended_at: null,
    id: 'live',
    input_tokens: 0,
    is_active: false,
    last_active: 0,
    message_count: 1,
    model: null,
    output_tokens: 0,
    preview: null,
    profile: 'default',
    source: null,
    started_at: 0,
    title: null,
    ...over
  }) as SessionInfo

function renderTile(requestGateway: ReturnType<typeof vi.fn>) {
  renderHook(() =>
    useSessionTileDelegate({
      archiveSession: vi.fn(async () => undefined),
      branchStoredSession: vi.fn(async () => undefined),
      executeSlashCommand: vi.fn(async () => undefined) as never,
      removeSession: vi.fn(async () => undefined),
      requestGateway: requestGateway as never,
      runtimeIdByStoredSessionIdRef: { current: new Map() },
      sessionStateByRuntimeIdRef: { current: new Map() },
      updateSessionState: vi.fn()
    })
  )
}

describe('useSessionTileDelegate resumeTile', () => {
  beforeEach(() => {
    clearAllPendingSessionModels()
    setSessions([])
    vi.mocked(getSessionMessages).mockClear()
  })

  afterEach(() => {
    clearAllPendingSessionModels()
    setSessions([])
  })

  it('carries the owning profile into a cold tile resume so it cannot fork profiles', async () => {
    // A tile opens a session owned by another profile. Resuming without the
    // profile lets the gateway fall back to the launch-profile DB and clone the
    // conversation into the wrong profile (#67603). The owning profile must ride
    // both the transcript prefetch and the resume RPC.
    setSessions([row({ id: 'stored-x', profile: 'ai-engineer' })])

    const requestGateway = vi.fn(async (method: string) =>
      method === 'session.resume' ? ({ session_id: 'runtime-1' } as never) : ({} as never)
    )

    renderTile(requestGateway)
    const runtimeId = await sessionTileDelegate()!.resumeTile('stored-x')

    expect(runtimeId).toBe('runtime-1')
    expect(getSessionMessages).toHaveBeenCalledWith('stored-x', 'ai-engineer')
    expect(requestGateway).toHaveBeenCalledWith('session.resume', {
      session_id: 'stored-x',
      cols: 96,
      profile: 'ai-engineer',
      omit_messages: true
    })
  })

  it('resolves and carries a default-profile session explicitly', async () => {
    setSessions([row({ id: 'stored-y', profile: 'default' })])

    const requestGateway = vi.fn(async (method: string) =>
      method === 'session.resume' ? ({ session_id: 'runtime-2' } as never) : ({} as never)
    )

    renderTile(requestGateway)
    await sessionTileDelegate()!.resumeTile('stored-y')

    expect(requestGateway).toHaveBeenCalledWith('session.resume', {
      session_id: 'stored-y',
      cols: 96,
      profile: 'default',
      omit_messages: true
    })
  })

  it('hydrates per-session state.usage immediately when resuming a split/tiled pane', async () => {
    setSessions([row({ id: 'stored-usage', profile: 'default' })])

    let capturedState = createClientSessionState('stored-usage')

    const requestGateway = vi.fn(async (method: string) =>
      method === 'session.resume'
        ? ({
            info: {
              cwd: '/tile/repo',
              model: 'claude-sonnet',
              usage: { calls: 3, context_used: 15_000, input: 10_000, output: 5_000, total: 15_000 }
            },
            session_id: 'runtime-usage'
          } as never)
        : ({} as never)
    )

    renderHook(() =>
      useSessionTileDelegate({
        archiveSession: vi.fn(async () => undefined),
        branchStoredSession: vi.fn(async () => undefined),
        executeSlashCommand: vi.fn(async () => undefined) as never,
        removeSession: vi.fn(async () => undefined),
        requestGateway: requestGateway as never,
        runtimeIdByStoredSessionIdRef: { current: new Map() },
        sessionStateByRuntimeIdRef: { current: new Map() },
        updateSessionState: (_rid, updater) => {
          capturedState = updater(capturedState)

          return capturedState
        }
      })
    )

    await sessionTileDelegate()!.resumeTile('stored-usage')

    expect(capturedState.usage).toMatchObject({
      calls: 3,
      context_used: 15_000,
      total: 15_000
    })
    expect(capturedState.cwd).toBe('/tile/repo')
  })

  it('ships a pending stored-session model override on tile resume and replays config.set when backend ignores it', async () => {
    setSessions([row({ id: 'stored-pending', profile: 'default' })])
    setPendingSessionModel('stored-pending', { model: 'grok-4.7', provider: 'yeta' })

    let capturedState = createClientSessionState('stored-pending')

    const requestGateway = vi.fn(async (method: string) =>
      method === 'session.resume'
        ? ({
            info: { model: 'step-5', provider: 'stepfun' },
            session_id: 'runtime-pending'
          } as never)
        : ({} as never)
    )

    renderHook(() =>
      useSessionTileDelegate({
        archiveSession: vi.fn(async () => undefined),
        branchStoredSession: vi.fn(async () => undefined),
        executeSlashCommand: vi.fn(async () => undefined) as never,
        removeSession: vi.fn(async () => undefined),
        requestGateway: requestGateway as never,
        runtimeIdByStoredSessionIdRef: { current: new Map() },
        sessionStateByRuntimeIdRef: { current: new Map() },
        updateSessionState: (_rid, updater) => {
          capturedState = updater(capturedState)

          return capturedState
        }
      })
    )

    await sessionTileDelegate()!.resumeTile('stored-pending')

    expect(requestGateway).toHaveBeenCalledWith('session.resume', {
      session_id: 'stored-pending',
      cols: 96,
      profile: 'default',
      omit_messages: true,
      model: 'grok-4.7',
      provider: 'yeta'
    })
    expect(requestGateway).toHaveBeenCalledWith('config.set', {
      session_id: 'runtime-pending',
      key: 'model',
      value: 'grok-4.7 --provider yeta --session'
    })
    expect(capturedState.model).toBe('grok-4.7')
    expect(capturedState.provider).toBe('yeta')
    expect(getPendingSessionModel('stored-pending')).toBeUndefined()
  })
})
