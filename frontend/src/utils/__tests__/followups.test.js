import { describe, it, expect } from 'vitest'
import { addDays, buildFollowUpLists, deliveryLine, dueChip, replyStateText, serverToday, validateFollowUpForm, dateLabel } from '../followups'

const f = (id, extra = {}) => ({ followup_id: id, session_id: 's1', direction: 'you', status: 'open', due: null, created_at: `2026-12-0${id.length}T10:00:00Z`, ...extra })

describe('follow-up dates (issue #2636)', () => {
  it('uses the server offset, not the browser zone', () => {
    const noonUtc = Date.UTC(2026, 11, 28, 23, 30)
    expect(serverToday(noonUtc, 0)).toBe('2026-12-28')
    expect(serverToday(noonUtc, 120)).toBe('2026-12-29') // server at UTC+2 is already tomorrow
    expect(serverToday(noonUtc, -300)).toBe('2026-12-28')
  })
  it('chips are in days', () => {
    const t = '2026-12-28'
    expect(dueChip('2026-12-25', t)).toEqual({ text: 'Overdue 3d', tone: 'overdue' })
    expect(dueChip('2026-12-28', t).text).toBe('Today')
    expect(dueChip('2026-12-29', t).text).toBe('Tomorrow')
    expect(dueChip('2027-01-05', t).text).toBe('In 8d')
    expect(dueChip(null, t).text).toBe('No date')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(dateLabel('2027-01-05', t)).toBe('Jan 5, 2027')
  })
})

describe('follow-up lists', () => {
  const today = '2026-12-28'
  it('orders overdue, dated, then undated oldest first', () => {
    const items = [
      f('aaaa', { due: '2026-12-30' }), f('b', { due: '2026-12-20' }), f('cc', { due: '2026-12-27' }),
      f('ddd', { created_at: '2026-12-02T10:00:00Z' }), f('eeeee', { created_at: '2026-12-01T10:00:00Z' }),
    ]
    expect(buildFollowUpLists(items, today).next.map((x) => x.followup_id)).toEqual(['b', 'cc', 'aaaa', 'eeeee', 'ddd'])
  })
  it('splits waiting, not due yet (including snoozed), snoozed and ignored-but-updated', () => {
    const items = [
      f('w1', { direction: 'others', due: '2026-12-28' }), f('w2', { direction: 'others', due: '2026-12-20' }),
      f('w3', { direction: 'others', due: '2027-01-02' }), f('w4', { direction: 'others', status: 'snoozed', due: '2026-12-29' }),
      f('s1', { status: 'snoozed', due: '2026-12-30' }), f('i1', { direction: 'others', status: 'ignored', agent_updated: true }),
      f('i2', { status: 'ignored', agent_updated: false }), f('r1', { status: 'replied' }), f('gone', { session_id: 'x' }),
    ]
    const l = buildFollowUpLists(items, today, (id) => id === 's1')
    expect(l.waiting.map((x) => x.followup_id)).toEqual(['w2', 'w1'])
    expect(l.notDue.map((x) => x.followup_id)).toEqual(['w4', 'w3'])
    expect(l.snoozed.map((x) => x.followup_id)).toEqual(['s1'])
    expect(l.ignoredOthers.map((x) => x.followup_id)).toEqual(['i1'])
    expect(l.ignoredYou).toEqual([])
    expect(l.next.map((x) => x.followup_id)).toEqual(['r1']) // a replied item keeps its place; its row shows the reply state
  })
  it('lists closed items whose reply never arrived apart', () => {
    const l = buildFollowUpLists([f('d1', { status: 'done', undelivered_reply: { text: 't' } }), f('d2', { status: 'done' }), f('o1', { undelivered_reply: { text: 't' } })], today)
    expect(l.undelivered.map((x) => x.followup_id)).toEqual(['d1'])
    expect(l.next.map((x) => x.followup_id)).toEqual(['o1'])
  })
})

describe('reply composer line', () => {
  const s = (extra) => ({ state: 'active', is_processing: false, queue_paused: false, ...extra })
  it('says what happens for each session state', () => {
    expect(deliveryLine(s()).text).toContain('idle')
    expect(deliveryLine(s({ is_processing: true })).text).toContain('working')
    expect(deliveryLine(s({ state: 'paused' })).text).toContain('prompt')
    expect(deliveryLine(s({ state: 'terminated' })).text).toContain('started')
    expect(deliveryLine(s({ queue_paused: true })).text).toContain('paused')
    expect(deliveryLine(s({ state: 'error' }))).toMatchObject({ canSend: false })
    expect(deliveryLine(s()).canSend).toBe(true)
  })
  it('words the reply state of a row', () => {
    expect(replyStateText({ reply: { state: 'queued' } }, s())).toBe('Reply queued')
    expect(replyStateText({ reply: { state: 'queued' } }, s({ queue_paused: true }))).toContain('paused')
    expect(replyStateText({ reply: { state: 'delivered' } }, s())).toBe('Reply delivered, waiting for the agent')
    expect(replyStateText({}, s())).toBe('')
  })
})

describe('Follow up form validation', () => {
  it('needs what; waiting on someone needs who and a date', () => {
    expect(validateFollowUpForm({ what: ' ', direction: 'you', who: '', due: null }, '2026-12-28')).toEqual({ what: 'Describe the next step.' })
    const errors = validateFollowUpForm({ what: 'x', direction: 'others', who: '', due: null }, '2026-12-28')
    expect(Object.keys(errors).sort()).toEqual(['due', 'who'])
    expect(validateFollowUpForm({ what: 'x', direction: 'others', who: 'Dana', due: '2026-12-29' }, '2026-12-28')).toEqual({})
  })
})
