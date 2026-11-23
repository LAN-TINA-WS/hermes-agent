import { afterEach, describe, expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { setPrimaryGateway } from '@/store/gateway'
import { applyReaction, QUICK_REACTIONS, toggleMessageReaction } from '@/store/reactions'
import { $activeSessionId, $messages, setMessages } from '@/store/session'
import {
  $sessionStates,
  $sessionTileDelegate,
  clearAllSessionStates,
  publishSessionState,
  setSessionTileDelegate
} from '@/store/session-states'
import type { MessageReaction } from '@/types/hermes'

const at = 1_700_000_000

function reaction(emoji: string, author: MessageReaction['author']): MessageReaction {
  return { emoji, author, at }
}

describe('applyReaction', () => {
  it('adds a reaction to an empty message', () => {
    expect(applyReaction(undefined, '❤️', 'user')).toMatchObject([{ emoji: '❤️', author: 'user' }])
  })

  it('replaces the same author’s existing reaction (one per author)', () => {
    const next = applyReaction([reaction('❤️', 'user')], '😂', 'user')

    expect(next).toHaveLength(1)
    expect(next[0].emoji).toBe('😂')
  })

  it('retracts when the live reaction is re-sent', () => {
    expect(applyReaction([reaction('👍', 'user')], '👍', 'user')).toEqual([])
  })

  it('clears on an explicit null', () => {
    expect(applyReaction([reaction('👍', 'user')], null, 'user')).toEqual([])
  })

  it('keeps authors independent', () => {
    const next = applyReaction([reaction('🔥', 'agent')], '❤️', 'user')

    expect(next.map(r => r.author).sort()).toEqual(['agent', 'user'])
  })

  it('retracting one author leaves the other intact', () => {
    const next = applyReaction([reaction('🔥', 'agent'), reaction('❤️', 'user')], null, 'user')

    expect(next).toMatchObject([{ emoji: '🔥', author: 'agent' }])
  })

  it('never mutates the input array', () => {
    const before = [reaction('❤️', 'user')]
    const snapshot = [...before]

    applyReaction(before, '😂', 'user')

    expect(before).toEqual(snapshot)
  })
})

describe('QUICK_REACTIONS', () => {
  it('is the six iOS Tapback defaults, each distinct', () => {
    expect(QUICK_REACTIONS).toHaveLength(6)
    expect(new Set(QUICK_REACTIONS).size).toBe(6)
  })
})

describe('toggleMessageReaction T5-P2-2 tile session targeting', () => {
  afterEach(() => {
    setPrimaryGateway(null)
    $activeSessionId.set(null)
    setMessages([])
    clearAllSessionStates()
    $sessionTileDelegate.set(null)
    vi.restoreAllMocks()
  })

  it('sends message.react to the explicit tile sessionId and updates tile state without touching main $messages', async () => {
    const request = vi.fn(async () => ({
      row_id: 99,
      reactions: [{ emoji: '❤️', author: 'user' as const, at: 1 }]
    }))

    setPrimaryGateway({ request } as never)
    $activeSessionId.set('rt-main')
    setMessages([{ id: 'm-main', role: 'assistant', parts: [{ type: 'text', text: 'main msg' }] }])

    publishSessionState('rt-tile', {
      ...createClientSessionState('stored-tile'),
      messages: [{ id: 'm-tile', role: 'assistant', parts: [{ type: 'text', text: 'tile msg' }] }]
    })

    setSessionTileDelegate({
      archiveSession: async () => undefined,
      branchSession: async () => undefined,
      deleteSession: async () => undefined,
      executeSlash: async () => undefined,
      interruptSession: async () => undefined,
      resumeTile: async () => 'rt-tile',
      submitToSession: async () => undefined,
      updateSession: (runtimeId, updater) => {
        const prev = $sessionStates.get()[runtimeId]!
        const next = updater(prev)
        publishSessionState(runtimeId, next)

        return next
      }
    })

    await toggleMessageReaction(
      { id: 'm-tile', role: 'assistant', parts: [{ type: 'text', text: 'tile msg' }] },
      '❤️',
      'user',
      'rt-tile'
    )

    expect(request).toHaveBeenCalledWith('message.react', {
      session_id: 'rt-tile',
      newest_role: 'assistant',
      emoji: '❤️',
      author: 'user'
    })
    expect($sessionStates.get()['rt-tile']?.messages[0]?.reactions).toEqual([
      { emoji: '❤️', author: 'user', at: 1 }
    ])
    expect($sessionStates.get()['rt-tile']?.messages[0]?.rowId).toBe(99)
    expect($messages.get()[0]?.reactions).toBeUndefined()
  })
})
