import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { turnController } from '../app/turnController.js'
import { $turnState, getTurnState, resetTurnState } from '../app/turnStore.js'
import { getUiState, patchUiState, resetUiState } from '../app/uiStore.js'
import { STREAM_BATCH_MS } from '../config/timing.js'

// turnController.startMessage() treats "flash and yield" notices (the usage-band
// credits.usage and the one-time credits.grant_spent transition) as "show until next
// prompt": they flash once, then yield when the next turn starts. Depletion (and
// other notices) are sticky until the policy clears them.
describe('turnController.startMessage — flash-and-yield notices clear on next prompt', () => {
  beforeEach(() => {
    resetUiState()
    resetTurnState()
    turnController.fullReset()
  })

  it('clears a standing credits.usage notice when a new turn starts', () => {
    patchUiState({
      notice: { key: 'credits.usage', kind: 'sticky', level: 'warn', text: '⚠ Credits 90% used · $20.00 cap' }
    })
    turnController.startMessage()
    expect(getUiState().notice).toBeNull()
  })

  it('clears a standing credits.grant_spent notice when a new turn starts', () => {
    // One-time "you've crossed onto top-up" heads-up — shouldn't camp the bar
    // (e.g. "Grant spent · $990 top-up left" with plenty of top-up remaining).
    patchUiState({
      notice: { key: 'credits.grant_spent', kind: 'sticky', level: 'info', text: '• Grant spent · $990.00 top-up left' }
    })
    turnController.startMessage()
    expect(getUiState().notice).toBeNull()
  })

  it('leaves a sticky credits.depleted notice across a new turn', () => {
    patchUiState({
      notice: {
        key: 'credits.depleted',
        kind: 'sticky',
        level: 'error',
        text: '✕ Credit access paused · run /topup to top up'
      }
    })
    turnController.startMessage()
    expect(getUiState().notice?.key).toBe('credits.depleted')
  })
})

describe('turnController reasoning batching, cap, and toolProgressTimer cleanup (B-04)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetUiState()
    resetTurnState()
    turnController.fullReset()
    patchUiState({ showReasoning: true })
  })

  afterEach(() => {
    turnController.fullReset()
    vi.useRealTimers()
  })

  it('batches syncReasoningSegment into scheduleReasoning timer instead of patching per token', () => {
    turnController.startMessage()

    let segmentUpdates = 0
    let lastSegments = getTurnState().streamSegments
    const unsub = $turnState.listen(state => {
      if (state.streamSegments !== lastSegments) {
        lastSegments = state.streamSegments
        segmentUpdates += 1
      }
    })

    try {
      for (let i = 0; i < 25; i++) {
        turnController.recordReasoningDelta(`tok${i} `)
      }

      // No synchronous streamSegments mutation during the burst.
      expect(segmentUpdates).toBe(0)
      expect(getTurnState().streamSegments).toEqual([])

      vi.advanceTimersByTime(STREAM_BATCH_MS)

      // Exactly one batched update containing all accumulated tokens.
      expect(segmentUpdates).toBe(1)
      expect(getTurnState().streamSegments).toHaveLength(1)
      expect(getTurnState().streamSegments[0]?.thinking).toContain('tok0')
      expect(getTurnState().streamSegments[0]?.thinking).toContain('tok24')
    } finally {
      unsub()
    }
  })

  it('caps activeReasoningText alongside reasoningText at 80KB', () => {
    turnController.startMessage()
    const chunk = 'a'.repeat(10_000)

    for (let i = 0; i < 12; i++) {
      turnController.recordReasoningDelta(chunk)
    }

    vi.advanceTimersByTime(STREAM_BATCH_MS)

    expect(turnController.reasoningText.length).toBeLessThanOrEqual(80_000)
    expect(getTurnState().streamSegments[0]?.thinking?.length ?? 0).toBeLessThanOrEqual(80_000)
  })

  it('clears toolProgressTimer in idle() and reset() so stale progress cannot overwrite tools', () => {
    turnController.startMessage()
    turnController.recordToolStart('t1', 'terminal', 'initial')
    turnController.recordToolProgress('terminal', 'updated-1')

    turnController.idle()
    expect(getTurnState().tools).toEqual([])

    vi.advanceTimersByTime(STREAM_BATCH_MS * 2)
    expect(getTurnState().tools).toEqual([])

    // Also verify reset() clears a pending toolProgressTimer.
    turnController.startMessage()
    turnController.recordToolStart('t2', 'terminal', 'initial')
    turnController.recordToolProgress('terminal', 'updated-2')

    turnController.reset()
    expect(getTurnState().tools).toEqual([])

    vi.advanceTimersByTime(STREAM_BATCH_MS * 2)
    expect(getTurnState().tools).toEqual([])
  })
})
