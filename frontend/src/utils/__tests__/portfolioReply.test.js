import { describe, it, expect } from 'vitest'
import { replyState, isSendChord } from '../portfolioReply'

const S = (state, is_processing = false) => ({ name: 'Alpha', state, is_processing })

describe('replyState', () => {
  const grid = [
    ['active', false, 'send', true, 'Send'],
    ['active', true, 'queue', true, 'Queue'],
    ['paused', false, 'queue', true, 'Queue'],
    ['paused', true, 'queue', true, 'Queue'],
    ['starting', false, 'disabled', false, 'Send'],
    ['created', false, 'disabled', false, 'Send'],
    ['terminating', false, 'disabled', false, 'Send'],
    ['terminated', false, 'disabled', false, 'Send'],
    ['error', false, 'disabled', false, 'Send'],
    ['bogus', false, 'disabled', false, 'Send'],
  ]
  it.each(grid)('%s processing=%s', (state, proc, kind, enabled, label) => {
    const r = replyState(S(state, proc))
    expect([r.kind, r.enabled, r.label]).toEqual([kind, enabled, label])
  })
  it('paused with a prompt block shown is disabled (answer first)', () => {
    const r = replyState(S('paused'), { promptShown: true })
    expect(r).toMatchObject({ kind: 'disabled', enabled: false, reason: 'waiting', openSession: false })
  })
  it('stopped-like states explain themselves and offer Open session, never auto-start', () => {
    for (const st of ['created', 'terminated', 'error']) {
      const r = replyState(S(st))
      expect(r.openSession).toBe(true)
      expect(r.text).toContain('Alpha is stopped')
    }
    expect(replyState(S('starting')).openSession).toBe(false)
  })
  it('not connected or backend unreachable disables an otherwise sendable session', () => {
    expect(replyState(S('active'), { connected: false })).toMatchObject({ enabled: false, reason: 'offline' })
    expect(replyState(S('active'), { backendBlocking: true })).toMatchObject({ enabled: false, reason: 'offline' })
    expect(replyState(S('terminated'), { connected: false }).reason).toBe('stopped')
  })
  it('missing session', () => {
    expect(replyState(null).reason).toBe('gone')
    expect(replyState(undefined).enabled).toBe(false)
  })
})

describe('isSendChord', () => {
  it('only Ctrl/Cmd+Enter sends', () => {
    expect(isSendChord({ key: 'Enter', ctrlKey: true })).toBe(true)
    expect(isSendChord({ key: 'Enter', metaKey: true })).toBe(true)
    expect(isSendChord({ key: 'Enter' })).toBe(false)
    expect(isSendChord({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(isSendChord({ key: 'Enter', ctrlKey: true, isComposing: true })).toBe(false)
    expect(isSendChord({ key: 'a', ctrlKey: true })).toBe(false)
  })
})
