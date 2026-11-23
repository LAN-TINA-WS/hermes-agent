import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  dropThreadScrollScope,
  getThreadScrollAtoms,
  notifyThreadEditClose,
  notifyThreadEditOpen,
  onScrollToBottomRequest,
  onThreadEditClose,
  onThreadEditOpen,
  requestScrollToBottom,
  resetThreadScroll,
  setThreadAtBottom
} from './thread-scroll'

describe('store/thread-scroll T5-P1-4 per-surface isolation', () => {
  afterEach(() => {
    resetThreadScroll('main')
    dropThreadScrollScope('tile:a')
    dropThreadScrollScope('tile:b')
  })

  it('isolates scrolledUp, jumpButtonVisible, and resetThreadScroll across main and tiles', () => {
    const main = getThreadScrollAtoms('main')
    const tileA = getThreadScrollAtoms('tile:a')
    const tileB = getThreadScrollAtoms('tile:b')

    setThreadAtBottom(false, 'tile:a')

    expect(tileA.$scrolledUp.get()).toBe(true)
    expect(tileA.$jumpButtonVisible.get()).toBe(true)
    expect(main.$scrolledUp.get()).toBe(false)
    expect(main.$jumpButtonVisible.get()).toBe(false)
    expect(tileB.$scrolledUp.get()).toBe(false)

    // Unmounting / resetting tile:b must NOT clear tile:a's scrolled state.
    setThreadAtBottom(false, 'tile:b')
    resetThreadScroll('tile:b')

    expect(tileB.$jumpButtonVisible.get()).toBe(false)
    expect(tileA.$jumpButtonVisible.get()).toBe(true)
  })

  it('isolates scroll-to-bottom and edit-hold callbacks per surface', () => {
    const mainScroll = vi.fn()
    const tileScroll = vi.fn()
    const mainEditOpen = vi.fn()
    const tileEditClose = vi.fn()

    const off1 = onScrollToBottomRequest(mainScroll, 'main')
    const off2 = onScrollToBottomRequest(tileScroll, 'tile:a')
    const off3 = onThreadEditOpen(mainEditOpen, 'main')
    const off4 = onThreadEditClose(tileEditClose, 'tile:a')

    requestScrollToBottom('tile:a')
    expect(tileScroll).toHaveBeenCalledTimes(1)
    expect(mainScroll).not.toHaveBeenCalled()

    notifyThreadEditOpen('tile:a')
    expect(mainEditOpen).not.toHaveBeenCalled()

    notifyThreadEditClose('main')
    expect(tileEditClose).not.toHaveBeenCalled()

    off1()
    off2()
    off3()
    off4()
  })
})
