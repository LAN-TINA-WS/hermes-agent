import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clearAllPendingSessionModels,
  clearPendingSessionModel,
  clearPendingSessionModelIfMatches,
  formatSessionModelConfigValue,
  getPendingSessionModel,
  resumedInfoMatchesModel,
  resumeModelOverrideParams,
  setPendingSessionModel,
  syncResumedSessionModel
} from './pending-session-model'

describe('pending-session-model', () => {
  afterEach(() => {
    clearAllPendingSessionModels()
  })

  it('stores, trims, retrieves, and selectively clears pending per-stored-session overrides', () => {
    setPendingSessionModel(' stored-1 ', { model: ' grok-4.7 ', provider: ' yeta ' })
    expect(getPendingSessionModel('stored-1')).toEqual({ model: 'grok-4.7', provider: 'yeta' })
    expect(resumeModelOverrideParams(getPendingSessionModel('stored-1'))).toEqual({
      model: 'grok-4.7',
      provider: 'yeta'
    })

    // Mismatched expectation preserves a newer override.
    clearPendingSessionModelIfMatches({ model: 'other', provider: 'yeta' }, 'stored-1')
    expect(getPendingSessionModel('stored-1')).toEqual({ model: 'grok-4.7', provider: 'yeta' })

    // Matching expectation clears it.
    clearPendingSessionModelIfMatches({ model: 'grok-4.7', provider: 'yeta' }, 'stored-1')
    expect(getPendingSessionModel('stored-1')).toBeUndefined()

    setPendingSessionModel('stored-2', { model: 'claude-sonnet-4', provider: '' })
    expect(resumeModelOverrideParams(getPendingSessionModel('stored-2'))).toEqual({ model: 'claude-sonnet-4' })
    expect(formatSessionModelConfigValue({ model: 'claude-sonnet-4', provider: '' })).toBe('claude-sonnet-4 --session')
    clearPendingSessionModel('stored-2')
    expect(getPendingSessionModel('stored-2')).toBeUndefined()
  })

  it('skips config.set when resumedInfo already matches and replays config.set when it disagrees', async () => {
    setPendingSessionModel('stored-ok', { model: 'grok-4.7', provider: 'yeta' })
    const requestGateway = vi.fn(async () => ({}))

    const confirmed = await syncResumedSessionModel({
      desired: { model: 'grok-4.7', provider: 'yeta' },
      requestGateway: requestGateway as never,
      resumedInfo: { model: 'grok-4.7', provider: 'yeta' },
      runtimeSessionId: 'rt-1',
      storedSessionIds: ['stored-ok']
    })

    expect(confirmed).toEqual({ applied: true })
    expect(requestGateway).not.toHaveBeenCalled()
    expect(getPendingSessionModel('stored-ok')).toBeUndefined()

    setPendingSessionModel('stored-stale', { model: 'grok-4.7', provider: 'yeta' })
    const replayed = await syncResumedSessionModel({
      desired: { model: 'grok-4.7', provider: 'yeta' },
      requestGateway: requestGateway as never,
      resumedInfo: { model: 'step-5', provider: 'stepfun' },
      runtimeSessionId: 'rt-2',
      storedSessionIds: ['stored-stale']
    })

    expect(replayed).toEqual({ applied: true })
    expect(requestGateway).toHaveBeenCalledWith('config.set', {
      session_id: 'rt-2',
      key: 'model',
      value: 'grok-4.7 --provider yeta --session'
    })
    expect(getPendingSessionModel('stored-stale')).toBeUndefined()
  })

  it('returns confirmRequired when config.set requires confirmation', async () => {
    setPendingSessionModel('stored-confirm', { model: 'opus-ultra', provider: 'anthropic' })
    const requestGateway = vi.fn(async () => ({
      confirm_required: true,
      confirm_message: 'Expensive model confirmation'
    }))

    const res = await syncResumedSessionModel({
      desired: { model: 'opus-ultra', provider: 'anthropic' },
      requestGateway: requestGateway as never,
      resumedInfo: { model: 'step-5', provider: 'stepfun' },
      runtimeSessionId: 'rt-3',
      storedSessionIds: ['stored-confirm']
    })

    expect(res).toEqual({
      applied: false,
      confirmMessage: 'Expensive model confirmation',
      confirmRequired: true
    })
    expect(getPendingSessionModel('stored-confirm')).toBeUndefined()
    expect(resumedInfoMatchesModel({ model: 'opus-ultra', provider: 'anthropic' }, { model: 'opus-ultra', provider: 'anthropic' })).toBe(true)
  })
})
