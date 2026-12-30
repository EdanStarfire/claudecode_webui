import { describe, it, expect } from 'vitest'
import { fleetState } from '@/utils/fleetStatus'
import { sessionBucket, presentAccentBuckets } from '@/utils/sessionBucket'

const s = (state, is_processing = false, extra = {}) => ({ session_id: 'x', state, is_processing, ...extra })

describe('sessionBucket (issue #2682)', () => {
  it.each([
    [s('active', true), 'working'],
    [s('starting'), 'working'],
    [s('paused', true), 'waiting'],
    [s('error'), 'error'],
    [s('active', false), 'idle'],
    [s('terminated'), 'off'],
    [s('created'), 'off'],
    [s('active', true, { is_ephemeral: true }), null],
    [null, null],
  ])('%j -> %s', (session, bucket) => expect(sessionBucket(session)).toBe(bucket))

  it('lists present states in the fixed order, ignoring idle, off and ephemeral', () => {
    expect(presentAccentBuckets([s('error'), s('active', true), s('paused')])).toEqual(['working', 'waiting', 'error'])
    expect(presentAccentBuckets([s('active'), s('terminated'), s('error', false, { is_ephemeral: true })])).toEqual([])
    expect(presentAccentBuckets([s('error'), s('active', true)])).toEqual(['working', 'error'])
  })

  it('agrees with the At a Glance fleet status line (fleetState) for every state', () => {
    for (const state of ['created', 'starting', 'active', 'paused', 'error', 'terminating', 'terminated', 'bogus', undefined]) {
      for (const p of [true, false]) {
        const session = s(state, p)
        expect(sessionBucket(session)).toBe(fleetState(session))
      }
    }
    expect(fleetState(null)).toBe('off')
  })
})
