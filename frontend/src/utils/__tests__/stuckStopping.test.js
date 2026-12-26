import { describe, it, expect } from 'vitest'
import { STUCK_STOPPING_MS, isStuckStopping, stateSinceMs } from '@/utils/sessionRules'

const NOW = Date.parse('2026-12-26T12:00:00Z')
const ago = (ms) => new Date(NOW - ms).toISOString()

describe('isStuckStopping (issue #2584)', () => {
  it('threshold is 30 s', () => expect(STUCK_STOPPING_MS).toBe(30_000))
  it.each([
    ['created', false], ['starting', false], ['active', false], ['paused', false],
    ['terminated', false], ['error', false], ['terminating', true], ['TERMINATING', true],
  ])('state %s (old timestamp) -> %s', (state, expected) => {
    expect(isStuckStopping({ state, state_changed_at: ago(600_000) }, NOW)).toBe(expected)
  })
  it('fresh / boundary / missing timestamps', () => {
    expect(isStuckStopping({ state: 'terminating', state_changed_at: ago(29_999) }, NOW)).toBe(false)
    expect(isStuckStopping({ state: 'terminating', state_changed_at: ago(30_000) }, NOW)).toBe(true)
    expect(isStuckStopping({ state: 'terminating' }, NOW)).toBe(false)
    expect(isStuckStopping({ state: 'terminating', state_changed_at: 'garbage' }, NOW)).toBe(false)
    expect(isStuckStopping(null, NOW)).toBe(false)
  })
  it('state_changed_at wins; updated_at is the fallback', () => {
    expect(stateSinceMs({ state_changed_at: ago(100_000), updated_at: ago(1_000) })).toBe(NOW - 100_000)
    expect(stateSinceMs({ updated_at: ago(1_000) })).toBe(NOW - 1_000)
    expect(stateSinceMs({})).toBeNull()
  })
})
