import { describe, it, expect } from 'vitest'
import grid from './fixtures/labelGridFrozen.json'
import { labelKind, sessionLabel } from '@/utils/portfolioLabels'
import {
  STATUS_FILTERS, classifySession, countStatuses, isIdleSession, makeSessionFilter, scopeSummaryParts, truncateQuery,
} from '@/utils/portfolioFilter'
import { buildPortfolioRows } from '@/utils/portfolioHierarchy'
import { sessionsInScope, countSessions } from '@/utils/portfolioScope'
import { customGroupOptions, sessionCustomGroupKey } from '@/utils/portfolioGrouping'

// Issue #2439 (Portfolio P6): count definitions, filter predicate, filtered row model.
const NOW = 1_000_000_000_000
const D = 86400000
const iso = (ms) => new Date(ms).toISOString()
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, last_activity_at: iso(NOW - 3600000), ...extra })
const cmp = (a, b) => a.session_id.localeCompare(b.session_id)

describe('labelKind / sessionLabel equivalence grid', () => {
  it('sessionLabel output is byte-identical to the frozen pre-refactor table', () => {
    const ages = [null, 0, 3600000, 5 * D - 1000, 5 * D, 5 * D + 1, 30 * D]
    let n = 0
    for (const status of ['starting', 'processing', 'paused', 'error', 'idle', 'stopped'])
      for (const unread of [true, false])
        for (const a of ages)
          for (const since of [null, 2 * 3600000]) {
            const k = `${status}|${unread}|${a}|${since}`
            const args = { status, unread, sinceMs: since, nowMs: NOW, quietSinceMs: a === null ? null : NOW - a }
            expect(sessionLabel(args), k).toEqual(grid[k])
            n++
          }
    expect(n).toBe(Object.keys(grid).length)
  })

  it('the label prefix and the count bucket come from the same kind', () => {
    const word = { processing: 'processing', paused: 'paused', error: 'error', unread: 'unread', stopped: 'stopped', quiet: 'quiet', starting: 'starting', idle: 'ago' }
    for (const status of ['starting', 'processing', 'paused', 'error', 'idle', 'stopped'])
      for (const unread of [true, false])
        for (const a of [null, 3600000, 5 * D, 30 * D]) {
          const args = { status, unread, nowMs: NOW, quietSinceMs: a === null ? null : NOW - a }
          const kind = labelKind(args)
          const text = sessionLabel(args).text
          if (kind === 'idle') expect(text === '—' || text.endsWith('ago')).toBe(true)
          else expect(text.startsWith(word[kind])).toBe(true)
        }
  })
})

describe('classifySession / countStatuses', () => {
  const k = (s, unread = false) => classifySession({ session: s, unread, nowMs: NOW })
  it('one bucket per definition', () => {
    expect(k(S('a', { is_processing: true }))).toBe('processing')
    expect(k(S('a', { state: 'paused' }))).toBe('paused')
    expect(k(S('a', { state: 'error' }))).toBe('error')
    expect(k(S('a'), true)).toBe('unread')
    expect(k(S('a', { last_activity_at: iso(NOW - 6 * D) }))).toBe('quiet')
    expect(k(S('a', { state: 'terminated' }))).toBe('stopped')
  })
  it('precedence', () => {
    expect(k(S('a', { is_processing: true }), true)).toBe('processing')
    expect(k(S('a', { state: 'paused' }), true)).toBe('paused')
    expect(k(S('a', { state: 'error' }), true)).toBe('error')
    expect(k(S('a', { state: 'terminated' }), true)).toBe('unread')
    expect(k(S('a', { last_activity_at: iso(NOW - 9 * D) }), true)).toBe('unread')
    expect(k(S('a', { state: 'terminated', last_activity_at: iso(NOW - 10 * D) }))).toBe('stopped')
    expect(k(S('a', { state: 'starting' }), true)).toBeNull()
    expect(k(S('a', { last_activity_at: undefined, created_at: undefined }))).toBeNull()
  })
  it('quiet boundary: 4d23h is idle, 5d is quiet', () => {
    expect(k(S('a', { last_activity_at: iso(NOW - 5 * D + 3600000) }))).toBeNull()
    expect(k(S('a', { last_activity_at: iso(NOW - 5 * D) }))).toBe('quiet')
  })
  it('every session is in at most one bucket (sum <= total; Idle is the overlapping filter)', () => {
    const states = ['active', 'paused', 'error', 'starting', 'terminated']
    const list = []
    for (let i = 0; i < 300; i++) {
      list.push(S(`s${i}`, { state: states[i % 5], is_processing: i % 3 === 0, last_activity_at: iso(NOW - (i % 9) * D) }))
    }
    const c = countStatuses(list, { isUnread: (id) => Number(id.slice(1)) % 4 === 0, nowMs: NOW })
    const { idle, ...buckets } = c
    expect(Object.values(buckets).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(list.length)
  })
  it('Idle (#2508) is display status idle: it overlaps Unread and Quiet, never the live statuses', () => {
    const list = [
      S('plain'), S('unread'), S('quiet', { last_activity_at: iso(NOW - 6 * D) }), S('unknown', { last_activity_at: undefined, created_at: undefined }),
      S('proc', { is_processing: true }), S('paused', { state: 'paused' }), S('err', { state: 'error' }),
      S('starting', { state: 'starting' }), S('stopped', { state: 'terminated' }),
    ]
    const c = countStatuses(list, { isUnread: (id) => id === 'unread', nowMs: NOW })
    expect(c).toEqual({ processing: 1, paused: 1, error: 1, unread: 1, idle: 4, quiet: 1, stopped: 1 })
    expect(list.filter(isIdleSession).map((s) => s.session_id)).toEqual(['plain', 'unread', 'quiet', 'unknown'])
    const f = makeSessionFilter({ status: 'idle', nowMs: NOW, isUnread: (id) => id === 'unread' })
    expect(list.filter((s) => f(s, null)).map((s) => s.session_id)).toEqual(['plain', 'unread', 'quiet', 'unknown'])
    const both = makeSessionFilter({ status: 'idle', query: 'QUI', nowMs: NOW })
    expect(list.filter((s) => both(s, null)).map((s) => s.session_id)).toEqual(['quiet'])
    // the quiet filter still shows only the quiet one: Idle does not change it
    const q = makeSessionFilter({ status: 'quiet', nowMs: NOW })
    expect(list.filter((s) => q(s, null)).map((s) => s.session_id)).toEqual(['quiet'])
  })
  it('STATUS_FILTERS is the ordered table of the seven filters', () => {
    expect(STATUS_FILTERS.map((f) => f.key)).toEqual(['processing', 'paused', 'error', 'unread', 'idle', 'quiet', 'stopped'])
    expect(STATUS_FILTERS.find((f) => f.key === 'idle').label).toBe('Idle')
    expect(STATUS_FILTERS.find((f) => f.key === 'quiet').label).toBe('Quiet over 5 days')
  })
})

describe('makeSessionFilter', () => {
  const g = { id: 'p1', name: 'Alpha Project' }
  const f = (o) => makeSessionFilter({ nowMs: NOW, ...o })
  it('is null when nothing is active', () => {
    expect(f({})).toBeNull()
    expect(f({ query: '   ' })).toBeNull()
  })
  it('matches name, role and project name, case-insensitively and trimmed', () => {
    const p = f({ query: '  BUILD ' })
    expect(p(S('a', { name: 'The Builder' }), g)).toBe(true)
    expect(p(S('a', { role: 'rebuilder' }), g)).toBe(true)
    expect(p(S('a', { role: null }), g)).toBe(false)
    expect(f({ query: 'alpha proj' })(S('a'), g)).toBe(true)
  })
  it('does not match the synthetic No project group by name', () => {
    const none = { id: '__none__', name: 'No project' }
    expect(f({ query: 'no proj' })(S('a'), none)).toBe(false)
    expect(f({ query: 'a' })(S('a'), none)).toBe(true)
  })
  it('treats special characters literally and survives long terms', () => {
    expect(f({ query: '.*[(' })(S('a', { name: 'x.*[(y' }), g)).toBe(true)
    expect(f({ query: '.*[(' })(S('a', { name: 'abc' }), g)).toBe(false)
    expect(f({ query: 'z'.repeat(5000) })(S('a'), g)).toBe(false)
  })
  it('status AND query', () => {
    const p = f({ status: 'paused', query: 'ali' })
    expect(p(S('alice', { state: 'paused' }), g)).toBe(true)
    expect(p(S('alice'), g)).toBe(false)
    expect(p(S('bob', { state: 'paused' }), g)).toBe(false)
  })
})

describe('scopeSummaryParts / truncateQuery', () => {
  it('truncates for display, keeps the full text', () => {
    const q = 'q'.repeat(30)
    expect(truncateQuery(q)).toBe(`${'q'.repeat(24)}…`)
    const p = scopeSummaryParts({ query: ` ${q} `, status: 'paused' })
    expect(p).toMatchObject({ grouping: 'by project', searchFull: q, status: 'Paused on you', flat: true })
    expect(scopeSummaryParts({}).flat).toBe(false)
  })
})

describe('sessionsInScope', () => {
  it('matches countSessions', () => {
    const projects = new Map([['p1', { project_id: 'p1', name: 'A', session_ids: ['a'] }], ['p2', { project_id: 'p2', name: 'B', session_ids: ['b'] }]])
    const sessions = new Map([['a', S('a')], ['b', S('b', { is_processing: true })], ['c', S('c', { is_ephemeral: true })]])
    expect(sessionsInScope('all', projects, sessions)).toHaveLength(2)
    expect(sessionsInScope('p2', projects, sessions).map((s) => s.session_id)).toEqual(['b'])
    expect(countSessions('all', projects, sessions)).toEqual({ total: 2, processing: 1 })
  })
})

describe('buildPortfolioRows with a filter', () => {
  const projects = [
    { project_id: 'p1', name: 'Alpha', working_directory: '/a', session_ids: ['a', 'b', 'c'] },
    { project_id: 'p2', name: 'Beta', working_directory: '/b', session_ids: ['d'] },
  ]
  const sessions = [
    S('a'), S('b', { parent_overseer_id: 'a', state: 'paused' }), S('c', { parent_overseer_id: 'b', state: 'paused' }),
    S('d', { state: 'error' }), S('e', { state: 'paused' }),
  ]
  const base = { projects, sessions, scope: 'all', collapsed: new Set(), compare: cmp }
  const ids = (m) => m.rows.map((r) => r.key)

  it('inactive output carries no filter fields and keeps the hierarchy', () => {
    const m = buildPortfolioRows(base)
    expect(m.filtered).toBe(false)
    expect(m.rows.find((r) => r.type === 'group').totalCount).toBeUndefined()
    expect(m.rows.find((r) => r.id === 'b').depth).toBe(2)
  })
  it('is flat at depth 1, a parent hidden by the filter makes a root, empty groups vanish', () => {
    const filter = makeSessionFilter({ status: 'paused', nowMs: NOW })
    const m = buildPortfolioRows({ ...base, filter })
    expect(ids(m)).toEqual(['p:p1', 's:b', 's:c', 'p:__none__', 's:e'])
    for (const r of m.rows.filter((r) => r.type === 'session')) {
      expect(r).toMatchObject({ depth: 1, hasChildren: false, childCount: 0, descendantCount: 0 })
    }
    expect(m.shown).toBe(3)
    expect(m.filtered).toBe(true)
    const g1 = m.rows[0]
    expect(g1).toMatchObject({ sessionCount: 2, totalCount: 3 })
    expect(g1.items.map((i) => i.id)).toEqual(['b', 'c'])
    expect(m.counts.sessions).toBe(3)
    expect(m.byProject.get('p1').sessions).toBe(2)
  })
  it('honours p: collapse, ignores s: keys and never mutates the collapsed set', () => {
    const collapsed = new Set(['p:p1', 's:b'])
    const before = [...collapsed]
    const filter = makeSessionFilter({ status: 'paused', nowMs: NOW })
    const m = buildPortfolioRows({ ...base, collapsed, filter })
    expect(ids(m)).toEqual(['p:p1', 'p:__none__', 's:e'])
    expect(m.rows[0]).toMatchObject({ expanded: false, sessionCount: 2 })
    expect([...collapsed]).toEqual(before)
    const m2 = buildPortfolioRows({ ...base, collapsed: new Set(['s:a']) })
    expect(m2.rows.find((r) => r.id === 'b')).toBeUndefined()
    // clearing restores the hierarchy exactly
    expect(ids(buildPortfolioRows({ ...base, collapsed: new Set(['s:a']), filter: null }))).toEqual(ids(m2))
  })
  it('scope + filter, and compare order is kept', () => {
    const filter = makeSessionFilter({ query: 'b', nowMs: NOW })
    const m = buildPortfolioRows({ ...base, scope: 'p1', filter, compare: (a, b) => cmp(b, a) })
    expect(ids(m)).toEqual(['p:p1', 's:b'])
    const none = buildPortfolioRows({ ...base, filter: makeSessionFilter({ query: 'zzz', nowMs: NOW }) })
    expect(none.rows).toEqual([])
    expect(none.shown).toBe(0)
  })
  it('project name search shows the whole project, not the synthetic group', () => {
    const filter = makeSessionFilter({ query: 'beta', nowMs: NOW })
    expect(ids(buildPortfolioRows({ ...base, filter }))).toEqual(['p:p2', 's:d'])
  })
})

describe('performance sanity at 1000 sessions', () => {
  const states = ['active', 'paused', 'error', 'terminated']
  const list = Array.from({ length: 1000 }, (_, i) => S(`s${String(i).padStart(4, '0')}`, {
    state: states[i % 4], is_processing: i % 7 === 0, last_activity_at: iso(NOW - (i % 12) * D), role: i % 5 ? 'dev' : null,
  }))
  const median = (fn) => {
    const t = []
    for (let i = 0; i < 50; i++) { const s = performance.now(); fn(); t.push(performance.now() - s) }
    return t.sort((a, b) => a - b)[25]
  }
  it('counts and the filtered row build stay well under the bound', () => {
    const isUnread = (id) => id.endsWith('3')
    const counts = median(() => countStatuses(list, { isUnread, nowMs: NOW }))
    const projects = [{ project_id: 'p1', name: 'Alpha', session_ids: list.map((s) => s.session_id) }]
    const filter = makeSessionFilter({ status: 'paused', query: 'dev', nowMs: NOW, isUnread })
    const build = median(() => buildPortfolioRows({ projects, sessions: list, scope: 'all', collapsed: new Set(), compare: cmp, isUnread, filter }))
    console.info(`[perf #2439] countStatuses(1000) median ${counts.toFixed(3)} ms; filtered buildPortfolioRows(1000) median ${build.toFixed(3)} ms`)
    expect(counts).toBeLessThan(25)
    expect(build).toBeLessThan(100)
  })
})

// Issue #2507: custom-group filter (per project group ids, like the overview; AND with status and search).
describe('custom-group filter', () => {
  const projects = [
    { project_id: 'p1', name: 'Alpha', session_ids: ['a', 'b', 'c'], kanban_groups: [{ group_id: 'g1', name: 'Doing' }, { group_id: 'g2', name: 'Done' }], kanban_group_assignments: { a: 'g1', b: 'g2', c: 'gone' } },
    { project_id: 'p2', name: 'Beta', session_ids: ['d', 'e'], kanban_groups: [{ group_id: 'h1', name: 'Doing' }], kanban_group_assignments: { d: 'h1' } },
    { project_id: 'p3', name: 'Gamma', session_ids: ['f'] },
  ]
  const sessions = [S('a'), S('b', { state: 'paused' }), S('c', { state: 'paused' }), S('d'), S('e'), S('f'), S('x')]
  const byId = new Map(projects.map((p) => [p.project_id, p]))
  const keyOf = (s, g) => sessionCustomGroupKey(byId.get(g?.id), s?.session_id)
  const shown = (customGroups, extra = {}) => {
    const filter = makeSessionFilter({ nowMs: NOW, customGroups: new Set(customGroups), customGroupKeyOf: keyOf, ...extra })
    return buildPortfolioRows({ projects, sessions, scope: 'all', collapsed: new Set(), compare: cmp, filter }).shownIds.sort()
  }

  it('is inactive without a selection', () => {
    expect(makeSessionFilter({ nowMs: NOW, customGroups: new Set(), customGroupKeyOf: keyOf })).toBeNull()
    expect(makeSessionFilter({ nowMs: NOW, customGroups: null })).toBeNull()
  })
  it('one group, several groups, several projects (ids are per project, same names do not collide)', () => {
    expect(shown(['cg:p1:g1'])).toEqual(['a'])
    expect(shown(['cg:p1:g1', 'cg:p1:g2'])).toEqual(['a', 'b'])
    expect(shown(['cg:p1:g1', 'cg:p2:h1'])).toEqual(['a', 'd'])
    expect(shown(['cg:p2:h1'])).toEqual(['d'])
  })
  it('Unassigned is per project and covers a deleted group id; projects without groups and project-less sessions never match', () => {
    expect(shown(['cg:p1:unassigned'])).toEqual(['c'])
    expect(shown(['cg:p2:unassigned'])).toEqual(['e'])
    expect(shown(['cg:p1:unassigned', 'cg:p2:unassigned'])).toEqual(['c', 'e'])
    expect(shown(['cg:p3:unassigned'])).toEqual(['f'])
    expect(shown(['cg:p1:g1', 'cg:p1:unassigned', 'cg:p2:h1', 'cg:p2:unassigned'])).not.toContain('x')
  })
  it('ANDs with status and search', () => {
    expect(shown(['cg:p1:g1', 'cg:p1:g2', 'cg:p1:unassigned'], { status: 'paused' })).toEqual(['b', 'c'])
    expect(shown(['cg:p1:g1', 'cg:p1:g2', 'cg:p1:unassigned'], { query: 'c' })).toEqual(['c'])
    expect(shown(['cg:p2:h1'], { status: 'paused' })).toEqual([])
  })
  it('customGroupOptions: per project groups plus Unassigned, qualified only when several projects have groups', () => {
    const all = customGroupOptions(projects, 'all')
    expect(all.map((o) => o.key)).toEqual(['cg:p1:g1', 'cg:p1:g2', 'cg:p1:unassigned', 'cg:p2:h1', 'cg:p2:unassigned'])
    expect(all.map((o) => o.label)).toEqual(['Alpha › Doing', 'Alpha › Done', 'Alpha › Unassigned', 'Beta › Doing', 'Beta › Unassigned'])
    expect(customGroupOptions(projects, 'p1').map((o) => o.label)).toEqual(['Doing', 'Done', 'Unassigned'])
    expect(customGroupOptions(projects, 'p3')).toEqual([])
    expect(customGroupOptions([], 'all')).toEqual([])
  })
  it('the summary names the selected groups (two by name, more by count)', () => {
    expect(scopeSummaryParts({ groupLabels: [] }).groups).toBeNull()
    expect(scopeSummaryParts({ groupLabels: ['A'] })).toMatchObject({ groups: 'Group: A', flat: true })
    expect(scopeSummaryParts({ groupLabels: ['A', 'B'] }).groups).toBe('Group: A, B')
    expect(scopeSummaryParts({ groupLabels: ['A', 'B', 'C'] })).toMatchObject({ groups: '3 groups', groupsFull: 'A, B, C' })
  })
})

// Issue #2553: global group filter.
describe('global group filter (#2553)', async () => {
  const { globalGroupOptions, sessionGlobalGroupKey } = await import('@/utils/portfolioGrouping')
  const GG = [{ group_id: 'g1', name: 'Billing' }, { group_id: 'g2', name: 'Onboarding' }]
  const byId = new Map(GG.map((g) => [g.group_id, g]))
  const S = (id, g, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, global_group_id: g, ...extra })
  const keyOf = (s) => sessionGlobalGroupKey(s, byId)

  it('keys: gg:<id>, gg:none for none and dangling', () => {
    expect([keyOf(S('a', 'g1')), keyOf(S('b', null)), keyOf(S('c', 'gone'))]).toEqual(['gg:g1', 'gg:none', 'gg:none'])
  })
  it('options: all groups under All (+ none when ungrouped), only populated groups in a project scope, nothing without groups', () => {
    const inScope = [S('a', 'g1'), S('b', null)]
    expect(globalGroupOptions(GG, inScope, 'all').map((o) => o.key)).toEqual(['gg:g1', 'gg:g2', 'gg:none'])
    expect(globalGroupOptions(GG, inScope, 'p1').map((o) => o.key)).toEqual(['gg:g1', 'gg:none'])
    expect(globalGroupOptions(GG, [S('a', 'g1')], 'p1').map((o) => o.key)).toEqual(['gg:g1'])
    expect(globalGroupOptions([], inScope, 'all')).toEqual([])
  })
  it('predicate: OR within the kind, AND with status, search and custom groups', () => {
    const f = makeSessionFilter({ nowMs: NOW, globalGroups: new Set(['gg:g1', 'gg:none']), globalGroupKeyOf: keyOf })
    expect([S('a', 'g1'), S('b', 'g2'), S('c', null)].map((s) => f(s, null))).toEqual([true, false, true])
    const both = makeSessionFilter({ status: 'stopped', query: 'a', nowMs: NOW, globalGroups: new Set(['gg:g1']), globalGroupKeyOf: keyOf })
    expect(both(S('a', 'g1', { state: 'terminated' }), null)).toBe(true)
    expect(both(S('a', 'g1'), null)).toBe(false)
    expect(both(S('a', 'g2', { state: 'terminated' }), null)).toBe(false)
    expect(makeSessionFilter({ nowMs: NOW, globalGroups: new Set() })).toBeNull()
  })
  it('summary: "Global: A, B" up to two, then a count; counts as filtering', () => {
    expect(scopeSummaryParts({ globalLabels: ['A', 'B'] })).toMatchObject({ global: 'Global: A, B', globalFull: 'A, B', flat: true })
    expect(scopeSummaryParts({ globalLabels: ['A', 'B', 'C'] }).global).toBe('3 global groups')
    expect(scopeSummaryParts({}).global).toBeNull()
  })
})
