import { describe, it, expect } from 'vitest'
import { makeComparator, SORT_OPTIONS } from '@/utils/portfolioSort'
import { buildPortfolioRows } from '@/utils/portfolioHierarchy'
import { groupByStatus, STATUS_GROUPS } from '@/utils/portfolioGrouping'

// Issue #2440 (P7): sort, grouping strategies and hierarchy rules (pure).
const MIN = 60000
const NOW = Date.UTC(2026, 11, 20, 12)
const iso = (ms) => new Date(ms).toISOString()
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', ...extra })
const sorted = (sort, list) => [...list].sort(makeComparator(sort)).map((s) => s.session_id)

describe('portfolioSort', () => {
  it('created: oldest first, missing last, then order, then id', () => {
    const list = [S('c', { created_at: iso(NOW) }), S('a', { created_at: iso(NOW - 5 * MIN) }), S('z'), S('y', { order: 1 }), S('x', { order: 0 })]
    expect(sorted('created', list)).toEqual(['a', 'c', 'x', 'y', 'z'])
  })
  it('name: A-Z numeric-aware, case-insensitive, null-safe', () => {
    const list = [S('1', { name: 'b10' }), S('2', { name: 'B2' }), S('3', { name: 'a' }), S('4', { name: null })]
    expect(sorted('name', list)).toEqual(['4', '3', '2', '1'])
  })
  it('activity: newest first using each of the three fields, never-active last', () => {
    const list = [
      S('a', { last_activity_at: iso(NOW - 10 * MIN) }), S('b', { latest_message_time: iso(NOW - 1 * MIN) }),
      S('c', { last_completion_at: iso(NOW - 5 * MIN) }), S('d'),
    ]
    expect(sorted('activity', list)).toEqual(['b', 'c', 'a', 'd'])
  })
  it('quiet: longest quiet first, never active after quiet, live last', () => {
    const list = [
      S('live', { is_processing: true, last_activity_at: iso(NOW - 99 * MIN) }), S('paused', { state: 'paused', last_activity_at: iso(NOW - 80 * MIN) }),
      S('new', { last_activity_at: iso(NOW - 1 * MIN) }), S('old', { last_activity_at: iso(NOW - 50 * MIN) }), S('never'),
    ]
    expect(sorted('quiet', list)).toEqual(['old', 'new', 'never', 'live', 'paused'])
  })
  it('reversed (#2506): primary key flips; missing values, order and id tie-breaks keep their direction', () => {
    const rs = (sort, list) => [...list].sort(makeComparator(sort, true)).map((s) => s.session_id)
    const list = [S('c', { created_at: iso(NOW) }), S('a', { created_at: iso(NOW - 5 * MIN) }), S('z'), S('y', { order: 1 }), S('x', { order: 0 })]
    expect(rs('created', list)).toEqual(['c', 'a', 'x', 'y', 'z'])
    const names = [S('1', { name: 'b10' }), S('2', { name: 'B2' }), S('3', { name: 'a' }), S('5', { name: 'a' })]
    expect(rs('name', names)).toEqual(['1', '2', '3', '5'])
    const act = [S('a', { last_activity_at: iso(NOW - 10 * MIN) }), S('b', { latest_message_time: iso(NOW - 1 * MIN) }), S('d'), S('e')]
    expect(rs('activity', act)).toEqual(['a', 'b', 'd', 'e'])
    const q = [
      S('live', { is_processing: true, last_activity_at: iso(NOW - 99 * MIN) }), S('new', { last_activity_at: iso(NOW - 1 * MIN) }),
      S('old', { last_activity_at: iso(NOW - 50 * MIN) }), S('never'),
    ]
    expect(rs('quiet', q)).toEqual(['new', 'old', 'never', 'live'])
  })
  it('reversed comparators stay deterministic total orders', () => {
    const list = Array.from({ length: 20 }, (_, i) => S(`s${i}`, { name: ['a', 'B'][i % 2], created_at: i % 3 ? iso(NOW - (i % 4) * MIN) : undefined, last_activity_at: i % 4 ? iso(NOW - (i % 5) * MIN) : undefined }))
    for (const { key } of SORT_OPTIONS) {
      const cmp = makeComparator(key, true)
      const ref = [...list].sort(cmp).map((s) => s.session_id)
      expect([...list].reverse().sort(cmp).map((s) => s.session_id)).toEqual(ref)
      for (const a of list) for (const b of list) expect(Math.sign(cmp(a, b)) + Math.sign(cmp(b, a))).toBe(0)
    }
  })
  it('every comparator is a deterministic total order (shuffles, equal keys fall back to id)', () => {
    let seed = 3
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const states = ['active', 'paused', 'stopped', 'error']
    const list = Array.from({ length: 40 }, (_, i) => S(`s${i}`, {
      name: ['a', 'B', 'a'][i % 3], state: states[i % 4], is_processing: i % 5 === 0,
      created_at: i % 7 ? iso(NOW - (i % 4) * MIN) : undefined, last_activity_at: i % 6 ? iso(NOW - (i % 5) * MIN) : undefined,
    }))
    for (const { key } of SORT_OPTIONS) {
      const cmp = makeComparator(key)
      const ref = sorted(key, list)
      for (let t = 0; t < 5; t++) {
        const shuffled = [...list].sort(() => rnd() - 0.5)
        expect(sorted(key, shuffled)).toEqual(ref)
      }
      for (const a of list.slice(0, 12)) for (const b of list.slice(0, 12)) {
        expect(Math.sign(cmp(a, b)) === -Math.sign(cmp(b, a))).toBe(true)
        for (const c of list.slice(0, 6)) if (cmp(a, b) <= 0 && cmp(b, c) <= 0) expect(cmp(a, c)).toBeLessThanOrEqual(0)
      }
    }
  })
})

const P = (id, name, extra = {}) => ({ project_id: id, name, session_ids: [], working_directory: `/w/${id}`, ...extra })
const cmp = makeComparator('name')
const build = (o) => buildPortfolioRows({
  projects: [P('p1', 'Alpha'), P('p2', 'Beta')], sessions: [], scope: 'all', collapsed: new Set(), compare: cmp, ...o,
})
const keys = (m) => m.rows.map((r) => r.key)

describe('status grouping', () => {
  const sessions = [
    S('err', { state: 'error' }), S('pau', { state: 'paused' }), S('run', { is_processing: true }), S('idle'),
    S('un-idle'), S('un-stop', { state: 'stopped' }), S('un-run', { is_processing: true }), S('stop', { state: 'stopped' }),
    S('start', { state: 'starting' }), S('un-start', { state: 'starting' }),
  ]
  const unread = new Set(['un-idle', 'un-stop', 'un-run', 'un-start'])
  const m = build({ sessions, grouping: 'status', isUnread: (id) => unread.has(id) })
  const members = (g) => m.rows.filter((r) => r.type === 'session' && r.key && m.rows.indexOf(r) > m.rows.findIndex((x) => x.key === g)).map((r) => r.id)
  it('fixed order, empty groups omitted, every session once', () => {
    const groups = m.rows.filter((r) => r.type === 'group').map((r) => r.key)
    expect(groups).toEqual(['st:error', 'st:paused', 'st:processing', 'st:unread', 'st:idle', 'st:stopped'])
    expect(m.rows.filter((r) => r.type === 'session').map((r) => r.id).sort()).toEqual(sessions.map((s) => s.session_id).sort())
    expect(m.counts.sessions).toBe(sessions.length)
  })
  it('buckets: live wins over unread, unread = not live, starting folds into Idle', () => {
    const g = (k) => m.rows.filter((r) => r.type === 'group').find((r) => r.key === k).items.map((i) => i.id).sort()
    expect(g('st:processing')).toEqual(['run', 'un-run'])
    expect(g('st:unread')).toEqual(['un-idle', 'un-stop'])
    expect(g('st:idle')).toEqual(['idle', 'start', 'un-start'])
    expect(g('st:stopped')).toEqual(['stop'])
    expect(members('st:error')).toContain('err')
  })
  it('flat: depth 1, no carets, even with parent links; groups carry kind and no path', () => {
    const f = build({ sessions: [S('a'), S('b', { parent_overseer_id: 'a' })], grouping: 'status' })
    const s = f.rows.filter((r) => r.type === 'session')
    expect(s.every((r) => r.depth === 1 && !r.hasChildren && r.childCount === 0)).toBe(true)
    expect(f.rows[0]).toMatchObject({ kind: 'status', cwd: '', name: 'Idle' })
  })
  it('groupByStatus lists the six groups in the table order', () => {
    expect(groupByStatus([], () => false).map((g) => g.name)).toEqual(STATUS_GROUPS.map((g) => g.name))
  })
})

describe('custom grouping', () => {
  const kan = { kanban_groups: [{ group_id: 'g1', name: 'Next' }, { group_id: 'g2', name: 'Later' }, { group_id: 'g3', name: 'Empty' }], kanban_group_assignments: { a: 'g2', b: 'g1', c: 'deleted' } }
  const projects = [P('p1', 'Alpha', kan), P('p2', 'Beta')]
  const sessions = [S('a'), S('b'), S('c'), S('d'), S('e', { project_id: 'p2' }), S('lost', { project_id: 'nope' })]
  it('several projects: "Project › Group" labels, group order, Unassigned last, empty hidden, No project plain', () => {
    const m = build({ projects, sessions, grouping: 'custom' })
    const g = m.rows.filter((r) => r.type === 'group')
    expect(g.map((r) => r.label)).toEqual(['Alpha › Next', 'Alpha › Later', 'Alpha › Unassigned', 'Beta › Unassigned', 'No project'])
    expect(g.map((r) => r.key)).toEqual(['cg:p1:g1', 'cg:p1:g2', 'cg:p1:unassigned', 'cg:p2:unassigned', 'cg:__none__'])
    expect(g.find((r) => r.key === 'cg:p1:unassigned').items.map((i) => i.id).sort()).toEqual(['c', 'd'])
    expect(g.every((r) => r.kind === 'custom' && r.cwd === '')).toBe(true)
  })
  it('one project in scope: plain names', () => {
    const m = build({ projects, sessions, grouping: 'custom', scope: 'p1' })
    expect(m.rows.filter((r) => r.type === 'group').map((r) => r.label)).toEqual(['Next', 'Later', 'Unassigned'])
  })
  it('project without groups: all Unassigned; 500 groups stay fast', () => {
    expect(build({ sessions: [S('x')], grouping: 'custom', scope: 'p1' }).rows[0]).toMatchObject({ label: 'Unassigned' })
    const defs = Array.from({ length: 500 }, (_, i) => ({ group_id: `g${i}`, name: `G${i}` }))
    const asg = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`s${i}`, `g${i}`]))
    const t = performance.now()
    const m = build({ projects: [P('p1', 'Alpha', { kanban_groups: defs, kanban_group_assignments: asg })], sessions: Array.from({ length: 500 }, (_, i) => S(`s${i}`)), grouping: 'custom', scope: 'p1' })
    expect(m.rows.filter((r) => r.type === 'group')).toHaveLength(500)
    expect(performance.now() - t).toBeLessThan(500)
  })
})

describe('hierarchy rules per grouping', () => {
  const sessions = [S('lead', { name: 'a' }), S('kid', { name: 'b', parent_overseer_id: 'lead' }), S('o', { name: 'c', project_id: 'p2' })]
  it('default grouping equals the explicit project grouping', () => {
    expect(build({ sessions })).toEqual(build({ sessions, grouping: 'project' }))
  })
  it('a filter forces flat in every grouping but grouping still decides the groups', () => {
    const filter = () => true
    expect(build({ sessions, filter, grouping: 'project' }).rows.filter((r) => r.type === 'session').every((r) => !r.hasChildren)).toBe(true)
    expect(keys(build({ sessions, filter, grouping: 'status' })).filter((k) => k.startsWith('st:'))).toEqual(['st:idle'])
  })
  it('none: no group rows, per-project trees, roots sorted globally, child follows parent', () => {
    const m = build({ sessions: [S('lead', { name: 'b' }), S('kid', { name: 'a', parent_overseer_id: 'lead' }), S('o', { name: 'c', project_id: 'p2' }), S('x', { name: 'a0', project_id: 'p2', parent_overseer_id: 'lead' })], grouping: 'none' })
    expect(m.rows.every((r) => r.type === 'session')).toBe(true)
    expect(m.rows.map((r) => `${r.depth}:${r.id}`)).toEqual(['1:x', '1:lead', '2:kid', '1:o'])
    expect(m.rows[0].level).toBe(1)
  })
  it('none honours s: collapse; filtering in none is flat and sorted globally', () => {
    const m = build({ sessions, grouping: 'none', collapsed: new Set(['s:lead']) })
    expect(m.rows.map((r) => r.id)).toEqual(['lead', 'o'])
    const f = build({ sessions, grouping: 'none', filter: () => true })
    expect(f.rows.map((r) => r.id)).toEqual(['lead', 'kid', 'o'])
  })
  it('the filter predicate receives the session project in every grouping', () => {
    const seen = []
    build({ sessions, grouping: 'status', filter: (s, p) => (seen.push(p.name), true) })
    expect(new Set(seen)).toEqual(new Set(['Alpha', 'Beta']))
  })
})
