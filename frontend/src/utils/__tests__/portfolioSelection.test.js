import { describe, it, expect } from 'vitest'
import { buildPortfolioRows, NO_PROJECT_ID } from '@/utils/portfolioHierarchy'
import { makeSessionFilter } from '@/utils/portfolioFilter'
import { makeComparator } from '@/utils/portfolioSort'
import {
  applicable, moveAvailability, moveTargetItems, pruneIds, rangeBetween, subtreeIds, triState, visibleSessionIds,
} from '@/utils/portfolioSelection'
import { groupMenuItems, projectMenuItems, sessionMenuItems } from '@/utils/portfolioMenus'
import { countSessions } from '@/utils/portfolioScope'

// Issue #2458 (P9): selection rules, pure.
const P = (id, name, session_ids = [], extra = {}) => ({ project_id: id, name, session_ids, working_directory: `/w/${id}`, ...extra })
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', ...extra })
const cmp = (a, b) => a.name.localeCompare(b.name)
const build = (o) => buildPortfolioRows({ projects: [P('p1', 'Alpha'), P('p2', 'Beta')], sessions: [], scope: 'all', collapsed: new Set(), compare: cmp, ...o })

describe('range / visible order', () => {
  const sessions = [S('lead'), S('b', { parent_overseer_id: 'lead' }), S('a', { parent_overseer_id: 'lead' }), S('z', { project_id: 'p2' })]
  it('follows display order, both directions, across groups', () => {
    const order = visibleSessionIds(build({ sessions }).rows)
    expect(order).toEqual(['lead', 'a', 'b', 'z'])
    expect(rangeBetween(order, 'lead', 'b')).toEqual(['lead', 'a', 'b'])
    expect(rangeBetween(order, 'z', 'a')).toEqual(['a', 'b', 'z'])
    expect(rangeBetween(order, 'a', 'a')).toEqual(['a'])
  })
  it('collapsed rows are not on screen; a missing anchor falls back to the target alone', () => {
    const order = visibleSessionIds(build({ sessions, collapsed: new Set(['s:lead']) }).rows)
    expect(order).toEqual(['lead', 'z'])
    expect(rangeBetween(order, 'a', 'z')).toEqual(['z'])
    expect(rangeBetween(order, 'lead', 'gone')).toEqual([])
  })
  it('follows each sort and grouping', () => {
    const list = [S('b', { name: 'b' }), S('a', { name: 'a' }), S('c', { name: 'c', project_id: 'p2' })]
    for (const grouping of ['project', 'status', 'custom', 'none']) {
      for (const sort of ['name', 'activity']) {
        const m = build({ sessions: list, grouping, compare: makeComparator(sort) })
        const order = visibleSessionIds(m.rows)
        expect(rangeBetween(order, order[0], order[order.length - 1])).toEqual(order)
      }
    }
  })
})

describe('triState', () => {
  it('none / some / all, an empty list is never all', () => {
    const sel = new Set(['a', 'b'])
    expect(triState([], sel)).toBe('none')
    expect(triState(['c'], sel)).toBe('none')
    expect(triState(['a', 'c'], sel)).toBe('some')
    expect(triState(['a', 'b'], sel)).toBe('all')
  })
})

describe('subtreeIds', () => {
  it('includes collapsed descendants from the fully expanded model', () => {
    const sessions = [S('lead'), S('a', { parent_overseer_id: 'lead' }), S('a1', { parent_overseer_id: 'a' }), S('b', { parent_overseer_id: 'lead' }), S('other')]
    const expanded = build({ sessions }).rows
    expect(subtreeIds(expanded, 'lead')).toEqual(['lead', 'a', 'a1', 'b'])
    expect(subtreeIds(expanded, 'a')).toEqual(['a', 'a1'])
    expect(subtreeIds(expanded, 'b')).toEqual(['b'])
    expect(subtreeIds(expanded, 'nope')).toEqual([])
  })
  it('under a filter the model is flat, so only shown sessions form a subtree', () => {
    const sessions = [S('boss'), S('kid', { parent_overseer_id: 'boss' })]
    const rows = build({ sessions, filter: makeSessionFilter({ query: 'kid', nowMs: 0 }) }).rows
    expect(subtreeIds(rows, 'kid')).toEqual(['kid'])
    expect(subtreeIds(rows, 'boss')).toEqual([])
  })
})

describe('pruneIds', () => {
  it('drops deleted / out-of-scope ids, keeps filter-hidden ones (they are live)', () => {
    const ids = new Set(['a', 'b', 'gone'])
    expect([...pruneIds(ids, ['a', 'b', 'hidden'])]).toEqual(['a', 'b'])
    expect(pruneIds(ids, ['a', 'b', 'gone'])).toBe(ids)
  })
})

describe('shownIds', () => {
  it('equals the shown count (footer) for every grouping, filtered or not, collapsed or not', () => {
    const sessions = [S('lead'), S('a', { parent_overseer_id: 'lead' }), S('b', { project_id: 'p2', state: 'terminated' }), S('c', { is_ephemeral: true })]
    const filter = makeSessionFilter({ status: 'stopped', nowMs: 0 })
    for (const grouping of ['project', 'status', 'custom', 'none']) {
      for (const f of [null, filter]) {
        for (const collapsed of [new Set(), new Set(['p:p1', 'p:p2', 's:lead', 'st:idle'])]) {
          const m = build({ sessions, grouping, filter: f, collapsed })
          expect(m.shownIds.length).toBe(m.shown)
          expect(new Set(m.shownIds).size).toBe(m.shownIds.length)
        }
      }
    }
    const m = build({ sessions })
    const projects = new Map([['p1', P('p1', 'Alpha')], ['p2', P('p2', 'Beta')]])
    expect(m.shownIds.length).toBe(countSessions('all', projects, new Map(sessions.map((s) => [s.session_id, s]))).total)
    expect(m.projectOf.get('b')).toBe('p2')
  })
})

describe('applicable', () => {
  const by = {
    proc: S('proc', { is_processing: true }), idle: S('idle'), paused: S('paused', { state: 'paused' }),
    created: S('created', { state: 'created' }), term: S('term', { state: 'terminated' }),
    err: S('err', { state: 'error' }), starting: S('starting', { state: 'starting' }),
  }
  const run = (ids, extra = {}) => applicable(ids, (id) => by[id], { isUnread: (id) => id === 'idle' || id === 'proc', ...extra })
  it('counts stop / start / unread / mid-turn from one place', () => {
    const r = run(Object.keys(by))
    expect(r.total).toBe(7)
    expect(r.stop).toEqual(['proc', 'idle', 'paused', 'created', 'err', 'starting'])
    expect(r.start).toEqual(['paused', 'created', 'term'])
    expect(r.midTurn).toEqual(['proc', 'paused'])
    expect(r.unread).toEqual(['idle'])
    expect(r.read).toEqual([])
    expect(r.projects).toEqual(['p1'])
  })
  it('read = finished turn, not unread, not processing (the Mark unread rule)', () => {
    const fin = { finished_turn_count: 2 }
    const sess = { a: S('a', fin), b: S('b', fin), c: S('c'), d: S('d', { ...fin, is_processing: true }) }
    const r = applicable(['a', 'b', 'c', 'd'], (id) => sess[id], { isUnread: (id) => id === 'b' })
    expect(r.read).toEqual(['a'])
    expect(r.unread).toEqual(['b'])
  })
  it('ERROR is not startable, TERMINATED is not stoppable, unknown ids are skipped', () => {
    const r = run(['err', 'term', 'ghost'])
    expect(r.start).toEqual(['term'])
    expect(r.stop).toEqual(['err'])
    expect(r.total).toBe(2)
  })
  it('projects use the model assignment, NO_PROJECT_ID kept', () => {
    const r = applicable(['idle', 'created'], (id) => by[id], { projectOf: (id) => (id === 'idle' ? 'p9' : NO_PROJECT_ID) })
    expect(r.projects.sort()).toEqual([NO_PROJECT_ID, 'p9'].sort())
  })
})

describe('Move to group', () => {
  const project = { id: 'p1', groups: [{ group_id: 'g1', name: 'One' }, { group_id: 'g2', name: 'Two' }], assignments: { a: 'g1', b: 'g1', c: 'gone' } }
  it('availability reasons (D5)', () => {
    expect(moveAvailability([], null).enabled).toBe(false)
    expect(moveAvailability(['p1', 'p2'], null).reason).toMatch(/different projects/)
    expect(moveAvailability([NO_PROJECT_ID], null).reason).toMatch(/without a project/)
    expect(moveAvailability(['p1'], { id: 'p1', groups: [], assignments: {} }).reason).toMatch(/no custom groups/)
    expect(moveAvailability(['p1'], project)).toEqual({ enabled: true, reason: '' })
  })
  it('omits the group all selected sessions already share', () => {
    expect(moveTargetItems(project, ['a', 'b']).map((i) => i.key)).toEqual(['move:unassigned', 'move:g2'])
    expect(moveTargetItems(project, ['a', 'x']).map((i) => i.key)).toEqual(['move:unassigned', 'move:g1', 'move:g2'])
    // a stale assignment counts as Unassigned
    expect(moveTargetItems(project, ['c']).map((i) => i.key)).toEqual(['move:g1', 'move:g2'])
  })
})

describe('menu entry points (rule tables)', () => {
  it('session menu: Select after Open and Show last turn; Select with children (N) only with children; opt-in', () => {
    const s = S('x')
    expect(sessionMenuItems(s).map((i) => i.key)).not.toContain('select')
    const keys = (o) => sessionMenuItems(s, o).map((i) => i.key)
    expect(keys({ selectable: true }).slice(0, 3)).toEqual(['open', 'show-turn', 'select'])
    expect(keys({ selectable: true })).not.toContain('select-subtree')
    const sub = sessionMenuItems(s, { selectable: true, descendants: 3 }).find((i) => i.key === 'select-subtree')
    expect(sub.label).toBe('Select with children (4)')
  })
  it('project menu: Select all (N), disabled at 0, absent unless opted in', () => {
    const project = { id: 'p1' }
    expect(projectMenuItems({ project }).map((i) => i.key)).not.toContain('select-all')
    expect(projectMenuItems({ project, selectCount: 5 }).find((i) => i.key === 'select-all')).toMatchObject({ label: 'Select all (5)' })
    expect(projectMenuItems({ project, selectCount: 0 }).find((i) => i.key === 'select-all')).toMatchObject({ disabled: true, hint: 'No sessions shown' })
    expect(projectMenuItems({ project: { id: NO_PROJECT_ID }, selectCount: 3 })).toBeNull()
  })
  it('custom group menu: Select all (N); status / synthetic groups still have none', () => {
    const group = { kind: 'custom', groupId: 'g1' }
    expect(groupMenuItems({ group, index: 0, count: 2 }).map((i) => i.key)).toEqual(['rename-group', 'move-up', 'move-down', 'd2', 'promote-group'])
    expect(groupMenuItems({ group, index: 0, count: 2, selectCount: 2 })[0]).toMatchObject({ key: 'select-all', label: 'Select all (2)' })
    expect(groupMenuItems({ group: { kind: 'status', groupId: 'x' }, selectCount: 1 })).toBeNull()
  })
})
