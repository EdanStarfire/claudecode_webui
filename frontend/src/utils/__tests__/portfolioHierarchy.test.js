import { describe, it, expect } from 'vitest'
import { buildPortfolioRows, NO_PROJECT_ID } from '@/utils/portfolioHierarchy'

const P = (id, name, session_ids = []) => ({ project_id: id, name, session_ids, working_directory: `/w/${id}` })
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', ...extra })
const cmp = (a, b) => a.name.localeCompare(b.name)
const build = (o) => buildPortfolioRows({ projects: [P('p1', 'Alpha'), P('p2', 'Beta')], sessions: [], scope: 'all', collapsed: new Set(), compare: cmp, ...o })
const ids = (m) => m.rows.map((r) => `${r.type === 'group' ? 'G' : r.depth}:${r.id}`)

describe('buildPortfolioRows', () => {
  it('nests children under a lead, sorted, with counts', () => {
    const m = build({ sessions: [S('lead'), S('b', { parent_overseer_id: 'lead' }), S('a', { parent_overseer_id: 'lead' }), S('a1', { parent_overseer_id: 'a' })] })
    expect(ids(m)).toEqual(['G:p1', '1:lead', '2:a', '3:a1', '2:b', 'G:p2'])
    const lead = m.rows.find((r) => r.id === 'lead')
    expect(lead).toMatchObject({ hasChildren: true, childCount: 2, descendantCount: 3 })
  })
  it('a project without parent links is flat (AC11)', () => {
    expect(ids(build({ sessions: [S('x'), S('y')] }))).toEqual(['G:p1', '1:x', '1:y', 'G:p2'])
  })
  it('orphans: parent in another project, deleted parent, self parent, malformed parent -> root', () => {
    const m = build({ sessions: [
      S('o1', { parent_overseer_id: 'z', project_id: 'p1' }), S('z', { project_id: 'p2' }),
      S('o2', { parent_overseer_id: 'gone' }), S('o3', { parent_overseer_id: 'o3' }),
      S('o4', { parent_overseer_id: 7 }), S('o5', { parent_overseer_id: '' }),
    ] })
    expect(ids(m)).toEqual(['G:p1', '1:o1', '1:o2', '1:o3', '1:o4', '1:o5', 'G:p2', '1:z'])
  })
  it('breaks 2- and 3-cycles deterministically, every session once', () => {
    const m = build({ sessions: [
      S('a', { parent_overseer_id: 'b' }), S('b', { parent_overseer_id: 'a' }),
      S('c', { parent_overseer_id: 'e' }), S('d', { parent_overseer_id: 'c' }), S('e', { parent_overseer_id: 'd' }),
    ] })
    const sess = m.rows.filter((r) => r.type === 'session')
    expect(sess.map((r) => r.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(sess.filter((r) => r.depth === 1).map((r) => r.id)).toEqual(['a', 'c'])
  })
  it('random parent graphs terminate and list each session exactly once', () => {
    let seed = 7
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let t = 0; t < 50; t++) {
      const n = 1 + Math.floor(rnd() * 12)
      const sessions = Array.from({ length: n }, (_, i) =>
        S(`s${i}`, { parent_overseer_id: rnd() < 0.8 ? `s${Math.floor(rnd() * n)}` : null }))
      const m = build({ sessions })
      expect(m.rows.filter((r) => r.type === 'session').map((r) => r.id).sort())
        .toEqual(sessions.map((s) => s.session_id).sort())
    }
  })
  it('sessions without a known project go to a trailing "No project" group (all scope only)', () => {
    const sessions = [S('a'), S('lost', { project_id: 'nope' }), S('none', { project_id: undefined })]
    const m = build({ sessions })
    expect(ids(m).slice(-3)).toEqual([`G:${NO_PROJECT_ID}`, '1:lost', '1:none'])
    expect(m.rows.find((r) => r.id === NO_PROJECT_ID).name).toBe('No project')
    expect(build({ sessions, scope: 'p1' }).rows.some((r) => r.id === NO_PROJECT_ID)).toBe(false)
    expect(m.counts.sessions).toBe(3)
  })
  it('membership by project.session_ids works without project_id', () => {
    const m = buildPortfolioRows({ projects: [P('p1', 'Alpha', ['x'])], sessions: [S('x', { project_id: undefined })], scope: 'all', collapsed: new Set(), compare: cmp })
    expect(ids(m)).toEqual(['G:p1', '1:x'])
  })
  it('scope filters to one project; ephemeral sessions are skipped', () => {
    const m = build({ scope: 'p2', sessions: [S('a'), S('b', { project_id: 'p2' }), S('e', { project_id: 'p2', is_ephemeral: true })] })
    expect(ids(m)).toEqual(['G:p2', '1:b'])
    expect(m.counts).toEqual({ sessions: 1, processing: 0 })
  })
  it('collapse omits descendants / sessions; counts still cover everything', () => {
    const sessions = [S('lead'), S('k', { parent_overseer_id: 'lead' }), S('o', { project_id: 'p2', state: 'active', is_processing: true })]
    expect(ids(build({ sessions, collapsed: new Set(['s:lead']) }))).toEqual(['G:p1', '1:lead', 'G:p2', '1:o'])
    const m = build({ sessions, collapsed: new Set(['p:p1']) })
    expect(ids(m)).toEqual(['G:p1', 'G:p2', '1:o'])
    expect(m.counts).toEqual({ sessions: 3, processing: 1 })
    expect(m.byProject.get('p1').sessions).toBe(2)
  })
  it('collapse state survives live changes (same key set)', () => {
    const collapsed = new Set(['s:lead'])
    const a = build({ sessions: [S('lead'), S('k', { parent_overseer_id: 'lead' })], collapsed })
    const b = build({ sessions: [S('lead', { name: 'renamed' }), S('k', { parent_overseer_id: 'lead' }), S('n', { parent_overseer_id: 'lead' })], collapsed })
    expect(a.rows.find((r) => r.id === 'lead').expanded).toBe(false)
    expect(b.rows.find((r) => r.id === 'lead').expanded).toBe(false)
    expect(b.rows.filter((r) => r.type === 'session')).toHaveLength(1)
  })
  it('uses the supplied sibling order (direction included)', () => {
    const desc = (a, b) => b.name.localeCompare(a.name)
    expect(ids(build({ sessions: [S('a'), S('b')], compare: desc })).slice(1, 3)).toEqual(['1:b', '1:a'])
  })
  it('flags unread via the supplied predicate only', () => {
    const m = build({ sessions: [S('a'), S('b')], isUnread: (id) => id === 'b' })
    expect(m.rows.filter((r) => r.unread).map((r) => r.id)).toEqual(['b'])
  })
  it('handles empty input and projects without sessions', () => {
    expect(build({}).rows.map((r) => r.id)).toEqual(['p1', 'p2'])
    expect(build({ projects: [] }).rows).toEqual([])
  })
})
