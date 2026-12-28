import { describe, it, expect } from 'vitest'
import {
  sinceList, snippet300, turnVisual, turnStatusLabel, interruptedBy, countsLine, turnNotes, stepTarget,
  promptModel, openQuery, parseTurnQuery, toolBreakdown, toMs, messageTitle, startedBy,
} from '../portfolioTurns'

const H = (number, ended, extra = {}) => ({ number, ended_at: ended, status: 'done', ...extra })

describe('sinceList', () => {
  it('lists unread turns oldest first, ignoring input order and running turns', () => {
    const r = sinceList([H(5, 500), H(3, 300), H(4, 400), H(6, null, { status: 'running' }), H(2, 200)], 250 * 1000)
    expect(r.mode).toBe('unread')
    expect(r.items.map((h) => h.number)).toEqual([3, 4, 5])
    expect(r.unreadCount).toBe(3)
  })
  it('all read -> up to date with the last three, oldest first', () => {
    const r = sinceList([H(1, 10), H(2, 20), H(3, 30), H(4, 40)], 1e9)
    expect(r.mode).toBe('upToDate')
    expect(r.items.map((h) => h.number)).toEqual([2, 3, 4])
  })
  it('boundary is exclusive and survives garbage', () => {
    expect(sinceList([H(1, 100)], 100 * 1000).mode).toBe('upToDate')
    expect(sinceList(null, 0).items).toEqual([])
    expect(sinceList([null, { x: 1 }, H(1, 5)], NaN).mode).toBe('unread')
  })
})

describe('sinceList states (#2545)', () => {
  const W = (n, kinds = ['permission']) => H(n, null, { status: 'waiting_on_you', pending_kinds: kinds })
  it('waiting with nothing unread -> waiting, prompt count, row listed', () => {
    const r = sinceList([H(1, 10), H(2, 20), W(3, ['permission', 'question'])], 1e9)
    expect(r.mode).toBe('waiting')
    expect(r.waitingCount).toBe(2)
    expect(r.waitingNumbers).toEqual([3])
    expect(r.items.map((h) => h.number)).toEqual([1, 2, 3])
  })
  it('waiting without pending_kinds counts one', () => {
    expect(sinceList([H(1, 10), { number: 2, status: 'waiting_on_you', ended_at: null }], 1e9).waitingCount).toBe(1)
  })
  it('running with nothing unread -> running, not up to date', () => {
    const r = sinceList([H(1, 10), H(2, null, { status: 'running' })], 1e9)
    expect(r.mode).toBe('running')
    expect(r.waitingCount).toBe(0)
  })
  it('none -> upToDate; waiting beats running', () => {
    expect(sinceList([H(1, 10)], 1e9).mode).toBe('upToDate')
    expect(sinceList([H(1, null, { status: 'running' }), W(2)], 1e9).mode).toBe('waiting')
  })
  it('unread plus waiting stays unread, the waiting turn is appended', () => {
    const r = sinceList([H(1, 100), W(2)], 0)
    expect(r.mode).toBe('unread')
    expect(r.unreadCount).toBe(1)
    expect(r.items.map((h) => h.number)).toEqual([1, 2])
    expect(r.waitingCount).toBe(1)
  })
})

describe('snippet300', () => {
  it('returns short text verbatim', () => expect(snippet300('hi')).toEqual({ text: 'hi', truncated: false, total: 2 }))
  it('caps at a word boundary with an ellipsis', () => {
    const t = 'word '.repeat(100)
    const r = snippet300(t)
    expect(r.truncated).toBe(true)
    expect(Array.from(r.text).length).toBeLessThanOrEqual(301)
    expect(r.text.endsWith('…')).toBe(true)
    expect(r.text).not.toMatch(/wor…$/)
  })
  it('never splits a surrogate pair', () => {
    const r = snippet300('😀'.repeat(400))
    expect(r.text).toBe('😀'.repeat(300) + '…')
    expect(r.total).toBe(400)
  })
  it('exactly 300 is not truncated', () => expect(snippet300('a'.repeat(300)).truncated).toBe(false))
})

describe('status', () => {
  it('shapes', () => {
    expect(turnVisual('continued')).toMatchObject({ shape: 'diamond', token: '--pf-muted' })
    expect(turnVisual('waiting_on_you').shape).toBe('half')
    expect(turnVisual('interrupted').token).toBe('--pf-st-error')
    expect(turnVisual('nope').key).toBe('stopped')
  })
  it('labels interrupted by user vs restart, continued', () => {
    expect(turnStatusLabel({ status: 'interrupted', ended_by: 'interrupt' })).toBe('Interrupted by user')
    expect(turnStatusLabel({ status: 'interrupted', ended_by: 'boundary' })).toBe('Interrupted: process restarted')
    expect(interruptedBy({ status: 'done' })).toBe(null)
    expect(turnStatusLabel({ status: 'continued', number: 2, continued_in: 3 })).toBe('Continued in')
    expect(messageTitle({ status: 'continued' })).toBe('Last message before the new message arrived')
  })
})

describe('misc', () => {
  it('countsLine: count, per-tool breakdown, duration; duration only without calls', () => {
    const calls = [...Array(7).fill('Bash'), ...Array(4).fill('Read'), 'Edit'].map((name) => ({ name }))
    const t = { tool_calls_total: 12, tool_calls: calls, resources: [1], links: [1], paused_s: 120, duration_s: 1560, ended_at: 5 }
    expect(countsLine(t)).toBe('12 tool calls · Bash ×7, Read ×4, Edit · 26m')
    expect(countsLine({ started_at: 1000, ended_at: null, tool_calls_total: 1, tool_calls: [{ name: 'Bash' }] }, 1000 * 1000 + 360000)).toBe('1 tool call · Bash · 6m so far')
    expect(countsLine({ started_at: 1000, ended_at: null }, 1000 * 1000 + 360000)).toBe('6m so far')
  })
  it('notes', () => {
    const prev = { number: 2, status: 'continued', continued_in: 3 }
    expect(turnNotes({ number: 3, unprompted_segments: 2 }, prev).map((n) => n.key)).toEqual(['from', 'follow'])
    expect(turnNotes({ number: 2, status: 'continued', continued_in: 3 }, null)[0]).toMatchObject({ lead: 'Continued in', target: 3 })
  })
  it('follow-up note names the turns that were continued into this one', () => {
    const all = { 2: { number: 2, status: 'continued', continued_in: 3 }, 3: { number: 3, status: 'continued', continued_in: 4 }, 1: { number: 1, status: 'done' } }
    const look = (n) => all[n] ?? null
    expect(turnNotes({ number: 4, unprompted_segments: 2 }, all[3], look).find((n) => n.key === 'follow').text)
      .toBe('Includes 2 follow-up runs (turns 2–3 were continued into this turn)')
    expect(turnNotes({ number: 3, unprompted_segments: 1 }, all[2], (n) => (n === 2 ? all[2] : null)).find((n) => n.key === 'follow').text)
      .toBe('Includes 1 follow-up run (turn 2 was continued into this turn)')
    expect(turnNotes({ number: 5, unprompted_segments: 3 }, null, look).find((n) => n.key === 'follow').text).toBe('Includes 3 follow-up runs')
  })
  it('step, query, open', () => {
    expect(stepTarget(1, 5, -1)).toBe(null)
    expect(stepTarget(5, 5, 1)).toBe(null)
    expect(stepTarget(3, 5, 1)).toBe(4)
    expect(parseTurnQuery('12')).toBe(12)
    expect(parseTurnQuery('0')).toBe(null)
    expect(parseTurnQuery('x')).toBe(null)
    expect(openQuery({ message_id: 'm1' })).toEqual({ msg: 'm1' })
    expect(openQuery({ message_id: null })).toEqual({})
  })
  it('toolBreakdown and toMs and startedBy', () => {
    expect(toolBreakdown([{ name: 'Read' }, { name: 'Edit' }, { name: 'Read' }])).toBe('Read ×2, Edit')
    expect(toMs(1700000000)).toBe(1700000000000)
    expect(toMs('2026-01-01T00:00:00Z')).toBe(Date.parse('2026-01-01T00:00:00Z'))
    expect(startedBy({ trigger: 'schedule', trigger_detail: 'nightly' })).toBe('schedule nightly')
    expect(startedBy({ trigger: 'user' })).toBe('you')
  })
  it('promptModel', () => {
    const p = promptModel({ pending_prompts: [{ kind: 'permission', tool: 'Bash', input: { command: 'ls' } }] })
    expect(p).toMatchObject({ kind: 'permission', command: 'ls' })
    expect(promptModel({ pending_prompts: [{ kind: 'question', questions: [{ question: 'Q', options: [] }] }] }).kind).toBe('question')
    expect(promptModel({ pending_prompts: [] })).toBe(null)
  })
})

import { headerShowsHeadline, formatClock, safeHttpUrl, resourceKind, parseCsv, findQueuedTurn } from '../portfolioTurns'
describe('format helpers', () => {
  it('formatClock same day vs other day', () => {
    const now = new Date(2026, 11, 22, 15, 0).getTime()
    expect(formatClock(new Date(2026, 11, 22, 9, 5).getTime() / 1000, now)).toBe('09:05')
    expect(formatClock(new Date(2026, 11, 20, 2, 0).getTime() / 1000, now)).toBe('Dec 20 02:00')
    expect(formatClock(null)).toBe('')
  })
  it('only http(s) links', () => {
    expect(safeHttpUrl('https://x.dev/a')).toBe('https://x.dev/a')
    expect(safeHttpUrl('javascript:alert(1)')).toBe(null)
  })
  it('resourceKind and parseCsv', () => {
    expect(resourceKind({ original_name: 'a.CSV' })).toEqual({ label: 'CSV', preview: 'csv' })
    expect(resourceKind({ original_name: 'n.md' }).preview).toBe('markdown')
    expect(resourceKind({ is_image: true }).preview).toBe('image')
    expect(resourceKind({ original_name: 'x.bin' }).preview).toBe(null)
    expect(parseCsv('a,b\n"x,1","y ""q"""\n')).toEqual([['a', 'b'], ['x,1', 'y "q"']])
  })
})

describe('headerShowsHeadline (issue #2543)', () => {
  const t = (status, rule = 'short_message') => ({ number: 1, status, headline: { text: 'x', rule } })
  it('hides the headline only on a finished turn', () => {
    expect(headerShowsHeadline(t('done'))).toBe(false)
    for (const s of ['running', 'waiting_on_you', 'error', 'interrupted', 'continued']) expect(headerShowsHeadline(t(s))).toBe(true)
  })
  it('keeps it for a done turn with a permission / question / error rule, and without a turn', () => {
    for (const r of ['permission', 'question', 'error']) expect(headerShowsHeadline(t('done', r))).toBe(true)
    expect(headerShowsHeadline(null)).toBe(true)
    expect(headerShowsHeadline({ status: 'done', headline: 'plain string' })).toBe(false)
  })
})

describe('findQueuedTurn (issue #2613)', () => {
  const entry = {
    headlines: new Map([[6, { trigger: 'schedule', queue_id: 'sched' }], [7, { trigger: 'queue', queue_id: 'other' }], [8, { trigger: 'queue', queue_id: 'mine' }]]),
    turns: new Map([[9, { trigger: 'queue', queue_id: 'mine2' }]]),
  }
  it('matches the exact queue id only, lowest turn first, headlines and full turns', () => {
    expect(findQueuedTurn(entry, ['mine'])).toEqual({ number: 8, queueId: 'mine' })
    expect(findQueuedTurn(entry, ['mine2', 'mine'])).toEqual({ number: 8, queueId: 'mine' })
    expect(findQueuedTurn(entry, ['mine2'])).toEqual({ number: 9, queueId: 'mine2' })
  })
  it('rejects scheduled prompts and other queue items', () => {
    expect(findQueuedTurn(entry, ['nope'])).toBe(null)
    expect(findQueuedTurn(entry, [])).toBe(null)
    expect(findQueuedTurn(null, ['mine'])).toBe(null)
  })
})

import { startLabel, startText } from '../portfolioTurns'

describe('turn started by a reply to a follow-up (issue #2637)', () => {
  it('names the follow-up in the meta line and the label', () => {
    expect(startedBy({ trigger: 'followup_reply', trigger_detail: 'Review PR 2420' })).toBe('your reply to: Review PR 2420')
    expect(startedBy({ trigger: 'followup_reply' })).toBe('your reply to a follow-up')
    expect(startLabel({ trigger: 'followup_reply', starting_message: { source: 'followup_reply' } })).toBe('Your reply to a follow-up')
    expect(startedBy({ trigger: 'queue' })).toBe('the queue')
  })
  it('shows the owner text with a context line; the full message is the fold', () => {
    const sm = { text: 'FULL MESSAGE', followup_reply: { what: 'Review PR', text: 'EU-only', done: false } }
    expect(startText(sm, () => null)).toEqual({ text: 'EU-only', received: 'FULL MESSAGE', plain: false, context: 'Reply to follow-up: Review PR' })
  })
})
