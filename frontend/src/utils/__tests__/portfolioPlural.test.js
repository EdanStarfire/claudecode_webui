import { describe, it, expect } from 'vitest'
import { plural, pluralOf } from '../portfolioPlural'

// Issue #2452
describe('portfolio count labels', () => {
  it('plural: 0 and 2 plural, exactly 1 singular', () => {
    expect(plural(0, 'session')).toBe('0 sessions')
    expect(plural(1, 'session')).toBe('1 session')
    expect(plural(2, 'session')).toBe('2 sessions')
  })
  it('pluralOf agrees with the total', () => {
    expect(pluralOf(0, 1, 'session')).toBe('0 of 1 session')
    expect(pluralOf(1, 2, 'session')).toBe('1 of 2 sessions')
  })
})
