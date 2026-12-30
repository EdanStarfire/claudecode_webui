import { describe, it, expect } from 'vitest'
import {
  buildCopyText, buildTiles, compareText, dayName, durationText, groupByProject, mergeRows, parsePeriod, parseView, sortLatest, splitActions, stepRows,
  ACTIVITY_SERIES,
} from '../followupHistory'

const totals = (over = {}) => ({
  completed: { total: 5, by_owner: 3, by_agent: 2, by_system: 0 }, ignored: 0, new: 8, median_close_seconds: 7200, followup_responses: 4,
  prompts_answered: 1, turns_started: 6, agent_asked_first: 0.4, ...over,
})
const report = (over = {}) => ({ days: 7, totals: totals(), previous_totals: totals({ new: 10, agent_asked_first: 0.5 }), ...over })

describe('period and view parsing', () => {
  it('accepts 7, 14 and 30, anything else is 7; report is the default view', () => {
    expect([parsePeriod('14'), parsePeriod('30'), parsePeriod('9'), parsePeriod(undefined), parsePeriod(['14'])]).toEqual([14, 30, 7, 7, 14])
    expect([parseView('all'), parseView('x'), parseView(undefined)]).toEqual(['all', 'report', 'report'])
  })
})

describe('compareText', () => {
  it('spells out the direction in words and an arrow', () => {
    expect(compareText(8, 10)).toMatchObject({ dir: 'down', arrow: '▼', text: 'down 2 from the previous 7 days' })
    expect(compareText(12, 10, 'count', 14).text).toBe('up 2 from the previous 14 days')
    expect(compareText(3, 3).text).toBe('same as the previous 7 days')
    expect(compareText(0.4, 0.5, 'percent').text).toBe('down 10 points from the previous 7 days')
  })
  it('has no comparison without a previous value', () => {
    expect(compareText(3, null).dir).toBe('none')
    expect(compareText(null, 3).dir).toBe('none')
  })
})

describe('buildTiles', () => {
  it('builds the six tiles with comparisons', () => {
    const tiles = buildTiles(report())
    expect(tiles.map((t) => t.key)).toEqual(['completed', 'new', 'responses', 'turns', 'asked-first', 'median'])
    expect(tiles[0].sub).toBe('3 by you, 2 by agents')
    expect(tiles.find((t) => t.key === 'new').compare.dir).toBe('down')
    expect(tiles.find((t) => t.key === 'median').value).toBe('2 h')
  })
  it('shows no comparison when the previous totals are not available, and a dash for no activity', () => {
    const tiles = buildTiles(report({ previous_totals: null, totals: totals({ agent_asked_first: null, median_close_seconds: null }) }))
    expect(tiles.every((t) => t.compare.dir === 'none')).toBe(true)
    expect(tiles.find((t) => t.key === 'asked-first')).toMatchObject({ value: '—', sub: 'no activity in this period' })
    expect(tiles.find((t) => t.key === 'median').value).toBe('—')
  })
})

describe('durationText', () => {
  it.each([[30, '30 s'], [600, '10 min'], [3600 * 3 + 1200, '3 h 20 min'], [86400 * 2 + 3600 * 4, '2 d 4 h']])('%s', (s, t) => expect(durationText(s)).toBe(t))
})

const it1 = (over) => ({ followup_id: 'f', what: 'A', project_id: 'p1', project_name: 'Alpha', session_name: 'S', closed_by: 'owner', closed_at: '2026-12-28T10:00:00+00:00', action_count: 2, ...over })

describe('lists', () => {
  it('groups by project, largest first, no project last among equals', () => {
    const g = groupByProject([it1({ followup_id: '1' }), it1({ followup_id: '2', project_id: null, project_name: null }), it1({ followup_id: '3', project_id: 'p2', project_name: 'Beta' }), it1({ followup_id: '4', project_id: 'p2', project_name: 'Beta' })])
    expect(g.map((x) => x.name)).toEqual(['Beta', 'Alpha', 'No project'])
  })
  it('orders stepped-in sessions by turns started first, plain counts', () => {
    const r = stepRows([{ session_name: 'a', turn_started: 1, followup_response: 9, prompt_answered: 0 }, { session_name: 'b', turn_started: 4, followup_response: 0, prompt_answered: 0 }])
    expect(r.map((x) => x.session_name)).toEqual(['b', 'a'])
  })
  it('sorts by latest action and merges a page without duplicates', () => {
    const a = { followup_id: 'a', what: 'a', last_action_at: '2026-12-28T10:00:00+00:00' }
    const b = { followup_id: 'b', what: 'b', last_action_at: '2026-12-29T10:00:00+00:00' }
    expect(sortLatest([a, b]).map((r) => r.followup_id)).toEqual(['b', 'a'])
    expect(mergeRows([a], [a, b]).map((r) => r.followup_id)).toEqual(['b', 'a'])
  })
  it('accessible name of a day names every value', () => {
    expect(dayName({ date: '2026-12-28', turn_started: 3, followup_response: 1 }, ACTIVITY_SERIES)).toMatch(/Dec 28: 3 turns started, 1 follow-up responses$/)
  })
})

describe('splitActions', () => {
  it('splits the actions of the period from the earlier ones and drops system entries', () => {
    const row = { followup_id: 'f', created_at: '2026-12-01T10:00:00+00:00', source: 'owner' }
    const history = [
      { at: '2026-12-25T10:00:00+00:00', actor: 'agent', from: 'open', to: 'open', reason: 'note', turn: 2, run: 1 },
      { at: '2026-12-26T10:00:00+00:00', actor: 'system', from: 'snoozed', to: 'open' },
      { at: '2026-12-27T10:00:00+00:00', actor: 'owner', from: 'open', to: 'done', reason: 'ok' },
    ]
    const lo = Date.parse('2026-12-24T00:00:00+00:00') / 1000
    const hi = Date.parse('2026-12-31T00:00:00+00:00') / 1000
    const s = splitActions(row, history, lo, hi)
    expect(s.period.map((a) => a.verb)).toEqual(['Updated', 'Marked done'])
    expect(s.earlier.map((a) => a.verb)).toEqual(['Added'])
  })
})

describe('buildCopyText', () => {
  it('is readable plain text: completed by project, then waiting on others', () => {
    const text = buildCopyText({
      period: { start: '2026-12-24', end: '2026-12-30' }, days: 7,
      completed: [it1({ what: 'Ship it', close_reason: 'Done in staging' })],
      waiting: [it1({ what: 'Get reply', who: 'Maya', direction: 'others', last_action_at: '2026-12-29T10:00:00+00:00', action_count: 1 })],
      completedTotal: 1, waitingTotal: 1,
    })
    expect(text).toContain('Completed (1)')
    expect(text).toContain('Alpha\n- Ship it (S; closed by you on Dec 28; 2 actions) — Done in staging')
    expect(text).toContain('Waiting on others, moved in this period (1)')
    expect(text).toContain('- Get reply — waiting on Maya')
    expect(text).not.toMatch(/[<>*]{2}/)
  })
  it('says when nothing happened and when the list is cut', () => {
    const text = buildCopyText({ period: { start: '2026-12-24', end: '2026-12-30' }, days: 7, completed: [], waiting: [], completedTotal: 0, waitingTotal: 0 })
    expect(text).toContain('Nothing was completed.')
    expect(text).toContain('Nothing moved.')
  })
})
