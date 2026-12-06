import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PRIMARY_SESSION_VIEW } from '@/app/chat/session-view'
import { createClientSessionState } from '@/lib/chat-runtime'

import { $modelPresets, applyModelPreset, getModelPreset, modelPresetKey, setModelPreset } from './model-presets'
import { clearNotifications } from './notifications'
import {
  $currentFastMode,
  $currentReasoningEffort,
  setActiveSessionId,
  setCurrentFastMode,
  setCurrentReasoningEffort
} from './session'
import {
  $sessionStates,
  $sessionTileDelegate,
  clearAllSessionStates,
  publishSessionState,
  setSessionTileDelegate
} from './session-states'

describe('model presets', () => {
  beforeEach(() => {
    $modelPresets.set({})
    setActiveSessionId(null)
    setCurrentFastMode(false)
    setCurrentReasoningEffort('')
    clearAllSessionStates()
    clearNotifications()
    $sessionTileDelegate.set(null)
  })

  afterEach(() => {
    setActiveSessionId(null)
    clearAllSessionStates()
    clearNotifications()
    $sessionTileDelegate.set(null)
  })

  it('round-trips a preset and merges patches without dropping prior fields', () => {
    setModelPreset('anthropic', 'claude-opus-4-8', { effort: 'high' })
    setModelPreset('anthropic', 'claude-opus-4-8', { fast: true })

    expect(getModelPreset('anthropic', 'claude-opus-4-8')).toEqual({ effort: 'high', fast: true })
  })

  it('returns an empty preset for unknown models', () => {
    expect(getModelPreset('x', 'y')).toEqual({})
  })

  it('keys by provider::model', () => {
    expect(modelPresetKey('openai', 'gpt-5.5')).toBe('openai::gpt-5.5')
  })

  it('pushes only the provided dimensions to the gateway', async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = []

    const request = async <T>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })

      return {} as T
    }

    await applyModelPreset({ effort: 'high' }, { failMessage: 'x', request, sessionId: 's1' })
    await applyModelPreset({}, { failMessage: 'x', request, sessionId: 's1' })

    expect(calls).toEqual([{ method: 'config.set', params: { key: 'reasoning', session_id: 's1', value: 'high' } }])
  })

  it('applies a fresh-draft preset locally without mutating gateway config', async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = []

    const request = async <T>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })

      return {} as T
    }

    await applyModelPreset({ effort: 'high', fast: true }, { failMessage: 'x', request, sessionId: null })

    expect($currentReasoningEffort.get()).toBe('high')
    expect($currentFastMode.get()).toBe(true)
    expect(calls).toEqual([])
  })

  it('patches $sessionStates on primary sessions so PRIMARY_SESSION_VIEW updates even without session.info, and rolls back on error', async () => {
    setActiveSessionId('rt-primary')
    setCurrentReasoningEffort('medium')
    setCurrentFastMode(false)
    publishSessionState('rt-primary', {
      ...createClientSessionState('stored-primary'),
      fast: false,
      reasoningEffort: 'medium'
    })

    setSessionTileDelegate({
      archiveSession: vi.fn(),
      branchSession: vi.fn(),
      deleteSession: vi.fn(),
      executeSlash: vi.fn(),
      interruptSession: vi.fn(),
      resumeTile: vi.fn(),
      submitToSession: vi.fn(),
      updateSession: (id, updater) => {
        const current = $sessionStates.get()[id] ?? createClientSessionState('stored-primary')
        const next = updater(current)
        publishSessionState(id, next)

        return next
      }
    })

    const request = vi.fn(async () => ({}) as never)

    await applyModelPreset(
      { effort: 'max', fast: true },
      { failMessage: 'failed', primary: true, request, sessionId: 'rt-primary' }
    )

    expect($sessionStates.get()['rt-primary']).toMatchObject({ fast: true, reasoningEffort: 'max' })
    expect(PRIMARY_SESSION_VIEW.$reasoningEffort.get()).toBe('max')
    expect(PRIMARY_SESSION_VIEW.$fast.get()).toBe(true)

    // Failure on reasoning rolls back both primary atoms and $sessionStates[sessionId].
    request.mockRejectedValueOnce(new Error('gateway rejected'))

    await applyModelPreset(
      { effort: 'low', fast: false },
      { failMessage: 'failed', primary: true, request, sessionId: 'rt-primary' }
    )

    expect($currentReasoningEffort.get()).toBe('max')
    expect($currentFastMode.get()).toBe(true)
    expect($sessionStates.get()['rt-primary']).toMatchObject({ fast: true, reasoningEffort: 'max' })
    expect(PRIMARY_SESSION_VIEW.$reasoningEffort.get()).toBe('max')
    expect(PRIMARY_SESSION_VIEW.$fast.get()).toBe(true)
  })

  it('rolls back an optimistically created $sessionStates slice when no prior slice existed', async () => {
    setActiveSessionId('rt-unseeded')
    setCurrentReasoningEffort('medium')
    setCurrentFastMode(false)

    setSessionTileDelegate({
      archiveSession: vi.fn(),
      branchSession: vi.fn(),
      deleteSession: vi.fn(),
      executeSlash: vi.fn(),
      interruptSession: vi.fn(),
      resumeTile: vi.fn(),
      submitToSession: vi.fn(),
      updateSession: (id, updater) => {
        const current = $sessionStates.get()[id] ?? createClientSessionState('stored-unseeded')
        const next = updater(current)
        publishSessionState(id, next)

        return next
      }
    })

    const request = vi.fn(async () => {
      throw new Error('gateway rejected')
    })

    // Primary with no prior $sessionStates entry falls back to prev primary atoms on rollback.
    await applyModelPreset(
      { effort: 'high', fast: true },
      { failMessage: 'failed', primary: true, request, sessionId: 'rt-unseeded' }
    )

    expect($currentReasoningEffort.get()).toBe('medium')
    expect($currentFastMode.get()).toBe(false)
    expect($sessionStates.get()['rt-unseeded']).toMatchObject({ fast: false, reasoningEffort: 'medium' })
    expect(PRIMARY_SESSION_VIEW.$reasoningEffort.get()).toBe('medium')
    expect(PRIMARY_SESSION_VIEW.$fast.get()).toBe(false)

    // Tile with no prior $sessionStates entry falls back to '' / false on rollback.
    await applyModelPreset(
      { effort: 'max', fast: true },
      { failMessage: 'failed', primary: false, request, sessionId: 'rt-tile-unseeded' }
    )

    expect($sessionStates.get()['rt-tile-unseeded']).toMatchObject({ fast: false, reasoningEffort: '' })
  })
})
