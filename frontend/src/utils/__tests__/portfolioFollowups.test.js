import { describe, it, expect } from 'vitest'
import { actionCountOf, actionsOf, actionsInTurn, buildTrayItem, countsText, filterTrayRows, resolveTurnLink, sortTrayItems, trayCounts } from '@/utils/portfolioFollowups'

// Issue #2674
const at = (m) => new Date(Date.UTC(2026, 11, 20, 10, m)).toISOString()
const item = (extra = {}) => ({ followup_id: 'f1', what: 'Check the build', status: 'open', source: 'agent', created_at: at(0), created_turn: 2, created_run: 1, history: [], ...extra })
const h = (m, extra = {}) => ({ at: at(m), actor: 'agent', from: 'open', to: 'open', reason: null, turn: 3, run: 1, ...extra })

describe('actionsOf', () => {
  it('starts with the creation, then the history in time order, with who, verb, text, turn and sent', () => {
    const a = actionsOf(item({ history: [
      h(5, { update: true, reason: 'still failing' }),
      h(9, { actor: 'owner', from: 'open', to: 'replied', reply: { text: 'Please retry', delivered_at: at(10) }, turn: 4 }),
      h(20, { actor: 'agent', from: 'replied', to: 'done', reason: 'fixed', turn: 5 }),
    ] }))
    expect(a.map((x) => [x.verb, x.who, x.text, x.turn, x.sent])).toEqual([
      ['Asked', 'Agent', '', 2, null], ['Updated', 'Agent', 'still failing', 3, null], ['Replied', 'You', 'Please retry', 4, 'sent'], ['Marked done', 'Agent', 'fixed', 5, null],
    ])
    expect(a.every((x) => x.run === 1)).toBe(true)
  })
  it('an owner-created item has no turn; owner actions say they were not sent; a note-less update has no text', () => {
    const a = actionsOf(item({ source: 'owner', created_turn: null, created_run: null, history: [
      { at: at(1), actor: 'owner', from: 'open', to: 'done', reason: 'ok', turn: null, run: null },
      { at: at(2), actor: 'agent', from: 'done', to: 'open', reason: 'agent_update', turn: 1, run: 1 },
      { at: at(3), actor: 'system', from: 'snoozed', to: 'open', reason: null, turn: null, run: null },
    ] }))
    expect(a[0]).toMatchObject({ verb: 'Added', who: 'You', turn: null, run: null })
    expect(a[1]).toMatchObject({ verb: 'Marked done', sent: 'not_sent', turn: null })
    expect(a[2]).toMatchObject({ text: '', verb: 'Reopened' })
    expect(a[3]).toMatchObject({ verb: 'Returned from snooze', who: 'System', sent: null })
  })
  it('issue #2676: a reply that ended without an update returns the item "Back to open", not "from snooze"', () => {
    const a = actionsOf(item({ history: [
      h(1, { actor: 'owner', from: 'open', to: 'replied', reply: { text: 'a', delivered_at: at(2) } }),
      { at: at(3), actor: 'system', from: 'replied', to: 'open', reason: 'No update from the agent after your reply', turn: null, run: null },
    ] }))
    expect(a[2]).toMatchObject({ verb: 'Back to open', who: 'System', text: 'No update from the agent after your reply' })
  })
  it('reply states: queued and not delivered; a mark-done reply', () => {
    const a = actionsOf(item({ history: [
      h(1, { actor: 'owner', to: 'replied', reply: { text: 'a' } }),
      h(2, { actor: 'owner', to: 'done', reply: { text: 'b', mark_done: true, outcome: 'not_delivered' } }),
    ] }))
    expect([a[1].sent, a[2].sent, a[2].verb]).toEqual(['queued', 'not_delivered', 'Replied and marked done'])
  })
})

describe('tray rows', () => {
  const rows = [
    buildTrayItem(item({ followup_id: 'a', what: 'Old open', history: [h(1)] })),
    buildTrayItem(item({ followup_id: 'b', what: 'New open', history: [h(30, { reason: 'Unique phrase', update: true })] })),
    buildTrayItem(item({ followup_id: 'c', what: 'Closed late', status: 'done', history: [h(50, { to: 'done' })] })),
    buildTrayItem(item({ followup_id: 'd', what: 'Closed early', status: 'ignored', history: [h(10, { to: 'ignored' })] })),
  ]
  it('orders open before completed, latest action first in each', () => {
    expect(sortTrayItems(rows).map((r) => r.id)).toEqual(['b', 'a', 'c', 'd'])
  })
  it('counts and filters titles and action text', () => {
    expect(countsText(trayCounts(rows))).toBe('2 open · 2 done')
    expect(filterTrayRows(rows, ' new ').map((r) => r.id)).toEqual(['b'])
    expect(filterTrayRows(rows, 'UNIQUE phrase').map((r) => r.id)).toEqual(['b'])
    expect(filterTrayRows(rows, '')).toBe(rows)
  })
  it('counts every action including a cut history', () => {
    expect(buildTrayItem(item({ history: [h(1)], action_count: 250, actions_truncated: true })).count).toBe(251)
  })
})

describe('issue #2685: one definition of an action', () => {
  // an owner-created item with two replies that both ended without an agent update: 3 actions (the Follow-ups page and /api/followups/actions), not 5
  const system = (m) => ({ at: at(m), actor: 'system', from: 'replied', to: 'open', reason: 'No update from the agent after your reply', turn: null, run: null })
  const twice = item({ source: 'owner', created_turn: null, created_run: null, history: [
    h(1, { actor: 'owner', from: 'open', to: 'replied', reply: { text: 'one' } }), system(2),
    h(3, { actor: 'owner', from: 'open', to: 'replied', reply: { text: 'two' } }), system(4),
  ] })
  it('counts the creation and owner and agent entries, not system entries (5 entries listed, 3 actions)', () => {
    const row = buildTrayItem(twice)
    expect(row.actions.map((a) => a.verb)).toEqual(['Added', 'Replied', 'Back to open', 'Replied', 'Back to open'])
    expect(row.count).toBe(3)
    expect(actionCountOf(twice)).toBe(3)
  })
  it('the last action is the last owner or agent one; system entries only stay in the list', () => {
    expect(buildTrayItem(twice).last).toMatchObject({ verb: 'Replied', who: 'You' })
  })
  it('a cut history uses the server count of owner and agent entries (system entries excluded there)', () => {
    expect(actionCountOf(item({ history: [h(1), { ...system(2) }], action_count: 11, actions_truncated: true }))).toBe(1 + 11)
  })
})

describe('turn links', () => {
  const runs = [{ number: 3, archiveId: 'A3', available: true, turns: 5 }, { number: 2, archiveId: null, available: false, turns: null }]
  const act = (run, turn) => ({ run, turn })
  it('current run, archived run, no archive, unknown run, no turn', () => {
    expect(resolveTurnLink(act(4, 7), 4, runs)).toMatchObject({ kind: 'current', turn: 7 })
    expect(resolveTurnLink(act(3, 2), 4, runs)).toMatchObject({ kind: 'run', archive: { archiveId: 'A3' } })
    expect(resolveTurnLink(act(3, 9), 4, runs)).toBe(null) // past the archive's turns
    expect(resolveTurnLink(act(2, 1), 4, runs)).toBe(null)
    expect(resolveTurnLink(act(1, 1), 4, runs)).toBe(null)
    expect(resolveTurnLink(act(4, 1), null, runs)).toBe(null) // current run unknown
    expect(resolveTurnLink(act(null, null), 4, runs)).toBe(null)
  })
  it('lists the actions recorded in one turn of one run in time order', () => {
    const rows = [buildTrayItem(item({ followup_id: 'a', history: [h(9, { turn: 3 })] })), buildTrayItem(item({ followup_id: 'b', created_turn: 3, history: [] }))]
    expect(actionsInTurn(rows, 1, 3).map((x) => [x.row.id, x.action.verb])).toEqual([['b', 'Asked'], ['a', 'Updated']])
    expect(actionsInTurn(rows, 2, 3)).toEqual([])
  })
})
