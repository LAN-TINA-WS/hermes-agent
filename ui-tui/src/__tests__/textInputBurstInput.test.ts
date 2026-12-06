import { describe, expect, it } from 'vitest'

import {
  applyAsyncPasteFallback,
  applyPrintableInsert,
  shouldRouteMultiCharInputAsPaste
} from '../components/textInput.js'

describe('applyPrintableInsert', () => {
  it('applies non-bracketed multi-character bursts immediately', () => {
    const burst = applyPrintableInsert('abc', 3, 'xxxxx')

    const repeated = [...'xxxxx'].reduce((state, ch) => applyPrintableInsert(state.value, state.cursor, ch)!, {
      cursor: 3,
      value: 'abc'
    })

    expect(burst).toEqual({ cursor: 8, value: 'abcxxxxx' })
    expect(burst).toEqual(repeated)
  })

  it('replaces the selected range for burst input', () => {
    expect(applyPrintableInsert('abZZef', 4, 'cd', { end: 4, start: 2 })).toEqual({
      cursor: 4,
      value: 'abcdef'
    })
  })

  it('rejects control or escape-bearing input', () => {
    expect(applyPrintableInsert('abc', 3, '\x1b[200~pasted')).toBeNull()
    expect(applyPrintableInsert('abc', 3, '\t')).toBeNull()
  })

  it('normalizes embedded tabs in single-line pastes instead of dropping them (B-07)', () => {
    expect(applyPrintableInsert('abc', 3, 'col1\tcol2')).toEqual({
      cursor: 13,
      value: 'abccol1  col2'
    })
    expect(applyPrintableInsert('abZZef', 4, '\tcd', { end: 4, start: 2 })).toEqual({
      cursor: 6,
      value: 'ab  cdef'
    })
    expect(applyPrintableInsert('abc', 3, 'ok\t\x07bad')).toBeNull()
  })
})

describe('applyAsyncPasteFallback (B-07)', () => {
  it('permits multiline and tabbed paste text when falling back after concurrent typing', () => {
    expect(applyAsyncPasteFallback('typed ', 6, 'line1\n\tline2\r\nline3')).toEqual({
      cursor: 24,
      value: 'typed line1\n\tline2\nline3'
    })
  })

  it('still rejects ESC and non-whitespace control characters', () => {
    expect(applyAsyncPasteFallback('abc', 3, 'hello\x1b[31mworld')).toBeNull()
    expect(applyAsyncPasteFallback('abc', 3, 'hello\x00world')).toBeNull()
    expect(applyAsyncPasteFallback('abc', 3, '')).toBeNull()
  })
})

describe('shouldRouteMultiCharInputAsPaste', () => {
  it('keeps newline-bearing chunks on the paste path', () => {
    expect(shouldRouteMultiCharInputAsPaste('hello\nworld')).toBe(true)
    expect(shouldRouteMultiCharInputAsPaste('hello\r\nworld'.replace(/\r\n/g, '\n'))).toBe(true)
  })

  it('treats repeated printable key bursts as immediate input', () => {
    expect(shouldRouteMultiCharInputAsPaste('xxxxx')).toBe(false)
  })
})
