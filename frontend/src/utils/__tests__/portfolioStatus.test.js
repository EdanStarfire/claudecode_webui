import { describe, it, expect } from 'vitest'
import { displayStatus } from '@/utils/portfolioStatus'

describe('displayStatus (issue #2429)', () => {
  it.each([
    ['active', true, 'processing', 'filled'],
    ['active', false, 'idle', 'ring'],
    ['paused', true, 'paused', 'half'],
    ['paused', false, 'paused', 'half'],
    ['error', true, 'error', 'triangle'],
    ['error', false, 'error', 'triangle'],
    ['starting', false, 'starting', 'ring'],
    ['created', false, 'stopped', 'square'],
    ['terminating', true, 'stopped', 'square'],
    ['terminated', false, 'stopped', 'square'],
    ['weird', false, 'stopped', 'square'],
    [undefined, undefined, 'stopped', 'square'],
  ])('%s / processing=%s -> %s', (state, proc, key, shape) => {
    const s = displayStatus({ state, is_processing: proc })
    expect(s.key).toBe(key)
    expect(s.shape).toBe(shape)
    expect(s.token).toMatch(/^--pf-st-/)
  })
  it('never throws on null / garbage', () => {
    for (const v of [null, undefined, 5, 'x', []]) expect(displayStatus(v).key).toBe('stopped')
  })
  it('only stopped is muted', () => {
    expect(displayStatus({ state: 'terminated' }).muted).toBe(true)
    expect(displayStatus({ state: 'active' }).muted).toBe(false)
  })
})
