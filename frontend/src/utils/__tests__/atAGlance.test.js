import { describe, it, expect } from 'vitest'
import { buildAtAGlance, badgeText } from '@/utils/atAGlance'

const projects = [{ project_id: 'p1', name: 'Alpha', session_ids: [] }]
const s = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', project_id: 'p1', ...extra })

function run(sessions, unreadIds = []) {
  return buildAtAGlance({ projects, sessions, isUnreviewed: (id) => unreadIds.includes(id) })
}

describe('buildAtAGlance membership (issue #2632)', () => {
  it('puts paused and errored sessions in Blocking only, even when unread', () => {
    const r = run([s('idle'), s('paused', { state: 'paused' }), s('err', { state: 'error' }), s('u', {})], ['paused', 'err', 'u'])
    expect(r.blocking.map((e) => e.id)).toEqual(['paused', 'err'])
    expect(r.unread.map((e) => e.id)).toEqual(['u'])
  })

  it('skips ephemeral sessions and keeps project-less ones', () => {
    const r = run([s('eph', { is_ephemeral: true, state: 'error' }), s('np', { project_id: null })], ['eph', 'np'])
    expect(r.blocking).toEqual([])
    expect(r.unread.map((e) => [e.id, e.projectName])).toEqual([['np', '']])
  })

  it('orders Blocking prompts before errors (oldest first) and Unread newest finish first', () => {
    const r = run(
      [
        s('e1', { state: 'error', state_changed_at: '2026-01-01T00:00:10Z' }),
        s('p2', { state: 'paused', state_changed_at: '2026-01-01T00:00:20Z' }),
        s('p1', { state: 'paused', state_changed_at: '2026-01-01T00:00:05Z' }),
        s('old', { last_completion_at: '2026-01-01T00:00:01Z' }),
        s('new', { last_completion_at: '2026-01-01T00:00:09Z' }),
      ],
      ['old', 'new']
    )
    expect(r.blocking.map((e) => e.id)).toEqual(['p1', 'p2', 'e1'])
    expect(r.unread.map((e) => e.id)).toEqual(['new', 'old'])
  })

  it('carries the error text as plain data and each session appears once', () => {
    const r = run([s('e', { state: 'error', error_message: '<b>boom</b>' })], ['e'])
    expect(r.blocking[0].errorText).toBe('<b>boom</b>')
    expect(r.blocking.length + r.unread.length).toBe(1)
  })

  it('caps the badge text', () => {
    expect(badgeText(7)).toBe('7')
    expect(badgeText(100)).toBe('99+')
  })
})
