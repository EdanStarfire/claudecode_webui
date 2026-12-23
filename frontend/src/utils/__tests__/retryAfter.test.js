import { describe, it, expect } from 'vitest'
import { parseRetryAfter, retryDelayMs } from '../retryAfter'

const NOW = Date.parse('2026-12-23T10:00:00Z')

describe('parseRetryAfter', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfter('3', NOW)).toBe(3)
    expect(parseRetryAfter(' 0 ', NOW)).toBe(0)
  })
  it('parses an HTTP-date relative to now', () => {
    expect(parseRetryAfter('Wed, 23 Dec 2026 10:00:10 GMT', NOW)).toBe(10)
    expect(parseRetryAfter('Wed, 23 Dec 2026 10:00:09.2 GMT', NOW)).toBe(10)
  })
  it('clamps a past date to 0', () => {
    expect(parseRetryAfter('Wed, 23 Dec 2026 09:00:00 GMT', NOW)).toBe(0)
  })
  it.each(['abc', '', '   ', '-5', '1.5', null, undefined, 42, 'Wed, 30 Dec 2026 10:00:00 GMT', '99999999'])(
    'rejects %j', (v) => { expect(parseRetryAfter(v, NOW)).toBeNull() })
})

describe('retryDelayMs', () => {
  it('clamps to [500, 30000] ms', () => {
    expect(retryDelayMs({ retryAfter: 0 }, 2000)).toBe(500)
    expect(retryDelayMs({ retryAfter: 3 }, 2000)).toBe(3000)
    expect(retryDelayMs({ retryAfter: 999 }, 2000)).toBe(30000)
  })
  it('uses the fallback without a usable retryAfter', () => {
    expect(retryDelayMs({ retryAfter: null }, 2000)).toBe(2000)
    expect(retryDelayMs({}, 2000)).toBe(2000)
    expect(retryDelayMs(null, 2000)).toBe(2000)
  })
  it('honours custom bounds', () => {
    expect(retryDelayMs({ retryAfter: 1 }, 0, { minMs: 2000, maxMs: 5000 })).toBe(2000)
  })
})
