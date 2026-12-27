import { describe, it, expect } from 'vitest'
import { replyState, isSendChord, isQueueChord, isPlainEnter } from '../portfolioReply'

const S = (state, is_processing = false) => ({ name: 'Alpha', state, is_processing })

describe('replyState', () => {
  // T6 (issue 2521): [state, processing, kind, enabled, immediate, delayed, label]
  const grid = [
    ['active', false, 'send', true, true, false, 'Send'],
    ['active', true, 'queue', true, true, true, 'Send now'],
    ['paused', false, 'queue', true, true, true, 'Send now'],
    ['paused', true, 'queue', true, true, true, 'Send now'],
    ['starting', false, 'disabled', false, false, false, 'Send'],
    ['created', false, 'later', true, false, true, 'Send'],
    ['terminated', false, 'later', true, false, true, 'Send'],
    ['terminating', false, 'disabled', false, false, false, 'Send'],
    ['error', false, 'disabled', false, false, false, 'Send'],
    ['bogus', false, 'disabled', false, false, false, 'Send'],
  ]
  it.each(grid)('%s processing=%s', (state, proc, kind, enabled, immediate, delayed, label) => {
    const r = replyState(S(state, proc))
    expect([r.kind, r.enabled, r.immediate, r.delayed, r.label]).toEqual([kind, enabled, immediate, delayed, label])
    expect(r.delayedLabel).toBe('Send when idle')
  })
  it.each(grid.filter((g) => g[3]))('%s processing=%s: offline disables both actions with the reason', (state, proc) => {
    expect(replyState(S(state, proc), { connected: false })).toMatchObject({ kind: 'disabled', enabled: false, immediate: false, delayed: false, reason: 'offline' })
  })
  it('disabled states carry a reason: error / terminating = stopped + Open session, starting = starting', () => {
    for (const st of ['error', 'terminating']) expect(replyState(S(st))).toMatchObject({ reason: 'stopped', openSession: true })
    expect(replyState(S('starting'))).toMatchObject({ reason: 'starting', openSession: false })
  })
  it('paused with a request open keeps BOTH actions and carries the waiting note (issue 2599)', () => {
    const r = replyState(S('paused'), { promptShown: true })
    expect(r).toMatchObject({ kind: 'queue', enabled: true, immediate: true, delayed: true, label: 'Send now', delayedLabel: 'Send when idle' })
    expect(r.note).toContain('Waiting on a request')
    expect(replyState(S('paused'), { promptShown: false }).note).toBe('')
    expect(replyState(S('active', true), { promptShown: true }).note).toBe('')
  })
  it('stopped-like disabled states explain themselves and offer Open session, never auto-start', () => {
    for (const st of ['error', 'terminating']) {
      const r = replyState(S(st))
      expect(r.openSession).toBe(true)
      expect(r.text).toContain('Alpha is stopped')
    }
    expect(replyState(S('starting')).openSession).toBe(false)
  })
  it('a stopped (created / terminated) session offers only the delayed action: the queue auto-starts it', () => {
    for (const st of ['created', 'terminated']) expect(replyState(S(st))).toMatchObject({ kind: 'later', immediate: false, delayed: true, openSession: false })
  })
  it('not connected or backend unreachable disables an otherwise sendable session', () => {
    expect(replyState(S('active'), { connected: false })).toMatchObject({ enabled: false, reason: 'offline' })
    expect(replyState(S('active'), { backendBlocking: true })).toMatchObject({ enabled: false, reason: 'offline' })
    expect(replyState(S('error'), { connected: false }).reason).toBe('stopped')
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

describe('isQueueChord', () => {
  it('only Ctrl/Cmd+Alt+Enter queues for later; it never counts as the immediate chord', () => {
    expect(isQueueChord({ key: 'Enter', ctrlKey: true, altKey: true })).toBe(true)
    expect(isQueueChord({ key: 'Enter', metaKey: true, altKey: true })).toBe(true)
    expect(isQueueChord({ key: 'Enter', ctrlKey: true })).toBe(false)
    expect(isQueueChord({ key: 'Enter', altKey: true })).toBe(false)
    expect(isQueueChord({ key: 'Enter', ctrlKey: true, altKey: true, shiftKey: true })).toBe(false)
    expect(isQueueChord({ key: 'Enter', ctrlKey: true, altKey: true, isComposing: true })).toBe(false)
    expect(isSendChord({ key: 'Enter', ctrlKey: true, altKey: true })).toBe(false)
  })
})

describe('isPlainEnter (#2583)', () => {
  it('only a bare Enter outside an IME composition', () => {
    expect(isPlainEnter({ key: 'Enter' })).toBe(true)
    expect(isPlainEnter({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(isPlainEnter({ key: 'Enter', ctrlKey: true })).toBe(false)
    expect(isPlainEnter({ key: 'Enter', metaKey: true })).toBe(false)
    expect(isPlainEnter({ key: 'Enter', altKey: true })).toBe(false)
    expect(isPlainEnter({ key: 'Enter', isComposing: true })).toBe(false)
    expect(isPlainEnter({ key: 'Enter', keyCode: 229 })).toBe(false)
    expect(isPlainEnter({ key: 'a' })).toBe(false)
  })
})
