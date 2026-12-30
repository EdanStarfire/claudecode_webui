import { describe, it, expect } from 'vitest'
import { fleetState, buildFleetStatus, isQuiet, sentence, formatSpan, formatAgo, formatNextRun, validQuietMinutes, startedByText } from '../fleetStatus'

const NOW = Date.parse('2026-03-10T12:00:00Z')
const s = (id, over = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, ...over })
const act = (o) => new Map(Object.entries(o))

describe('fleetState (issue #2681)', () => {
  it('puts every state in exactly one count', () => {
    expect(fleetState(s('a', { is_processing: true }))).toBe('working')
    expect(fleetState(s('a', { state: 'starting' }))).toBe('working')
    expect(fleetState(s('a'))).toBe('idle')
    expect(fleetState(s('a', { state: 'paused', is_processing: true }))).toBe('waiting')
    expect(fleetState(s('a', { state: 'error' }))).toBe('error')
    for (const state of ['created', 'terminated', 'terminating', 'weird']) expect(fleetState(s('a', { state }))).toBe('off')
  })
})

describe('buildFleetStatus', () => {
  const grouped = new Map([['p', [
    s('w1', { is_processing: true }), s('w2', { is_processing: true }), s('q', { is_processing: true }),
    s('i1', { last_completion_at: '2026-03-10T11:00:00Z' }), s('i2', { last_completion_at: '2026-03-10T11:30:00Z' }),
    s('pa', { state: 'paused' }), s('er', { state: 'error' }), s('of', { state: 'terminated' }),
  ]]])
  const activity = act({
    w1: { last_activity_at: NOW / 1000 - 5, processing_since: NOW / 1000 - 600 },
    w2: { last_activity_at: NOW / 1000 - 5, processing_since: NOW / 1000 - 1200 },
    q: { last_activity_at: NOW / 1000 - 700, processing_since: NOW / 1000 - 100 },
  })
  const out = buildFleetStatus({ grouped, projectNames: new Map([['p', 'Alpha']]), activity, nowMs: NOW, thresholdMin: 10 })

  it('counts add up and quiet is a hint on working only', () => {
    expect(out.counts).toEqual({ working: 3, waiting: 1, error: 1, idle: 2, off: 1 })
    expect(out.total).toBe(8)
    expect(out.quiet).toBe(1)
  })
  it('orders working quiet first then longest running; idle most recent first', () => {
    expect(out.lists.working.map((e) => e.session.session_id)).toEqual(['q', 'w2', 'w1'])
    expect(out.lists.idle.map((e) => e.session.session_id)).toEqual(['i2', 'i1'])
  })
  it('last activity is the newest signal of the fleet', () => {
    expect(out.lastActivityMs).toBe(NOW - 5000)
  })
  it('quiet clears on new activity and a paused session is never quiet', () => {
    const w = s('q', { is_processing: true })
    expect(isQuiet(w, act({ q: { last_activity_at: NOW / 1000 - 700 } }), NOW, 10)).toBe(true)
    expect(isQuiet(w, act({ q: { last_activity_at: NOW / 1000 - 1 } }), NOW, 10)).toBe(false)
    expect(isQuiet(s('q', { state: 'paused', is_processing: true }), act({ q: { last_activity_at: 1 } }), NOW, 10)).toBe(false)
  })
})

describe('working rows carry what it does and what started it', () => {
  it('reads the server fields as plain short text', () => {
    const grouped = new Map([['p', [s('w', { is_processing: true })]]])
    const activity = act({ w: { doing: 'Bash', started_by: 'schedule', started_by_name: 'Nightly '.padEnd(200, 'x'), last_activity_at: NOW / 1000 } })
    const [row] = buildFleetStatus({ grouped, projectNames: new Map(), activity, nowMs: NOW, thresholdMin: 10 }).lists.working
    expect(row.doing).toBe('Bash')
    expect(row.startedBy.length).toBeLessThanOrEqual('Started by schedule '.length + 60)
    expect(startedByText('user')).toBe('Started by you')
    expect(startedByText('comm', 'Planner')).toBe('Started by Planner')
    expect(startedByText('queue')).toBe('Started from the queue')
    expect(startedByText('followup_reply')).toBe('Started by your follow-up reply')
    expect(startedByText('relay')).toBe('Started by a Slack message')
    expect(startedByText('???')).toBe('')
  })
})

describe('text', () => {
  it('sentence', () => {
    expect(sentence(12, true)).toBe("You're caught up. 12 agents working")
    expect(sentence(1, false)).toBe('1 agent working')
    expect(sentence(0, true)).toBe("You're caught up. Nothing is running")
    expect(sentence(0, false)).toBe('Nothing is running')
  })
  it('spans and next run', () => {
    expect(formatSpan(2000)).toBe('just now')
    expect(formatSpan(45_000)).toBe('45 s')
    expect(formatSpan(185_000)).toBe('3 min')
    expect(formatSpan(7_500_000)).toBe('2 h 5 min')
    expect(formatAgo(1000)).toBe('just now')
    expect(formatAgo(120_000)).toBe('2 min ago')
    const now = new Date(2026, 2, 10, 12, 0).getTime()
    expect(formatNextRun(new Date(2026, 2, 10, 14, 30).getTime() / 1000, now, 'en-GB')).toBe('today 14:30')
    expect(formatNextRun(new Date(2026, 2, 11, 9, 0).getTime() / 1000, now, 'en-GB')).toBe('tomorrow 09:00')
    expect(formatNextRun(new Date(2026, 2, 13, 9, 0).getTime() / 1000, now, 'en-GB')).toMatch(/^Fri 09:00$/)
    expect(formatNextRun(new Date(2026, 3, 2, 9, 0).getTime() / 1000, now, 'en-GB')).toBe('2 Apr 09:00')
  })
  it('threshold bounds', () => {
    expect([0, 1, 120, 121, 2.5, '5', NaN].map(validQuietMinutes)).toEqual([false, true, true, false, false, false, false])
  })
})
