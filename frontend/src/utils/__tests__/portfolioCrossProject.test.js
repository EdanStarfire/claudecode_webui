import { describe, it, expect } from 'vitest'
import { buildPortfolioRows } from '../portfolioHierarchy'

const projects = [
  { project_id: 'ops', name: 'Ops', order: 0, session_ids: ['triage'] },
  { project_id: 'alerts', name: 'Alerts', order: 1, session_ids: ['ov', 't1'] },
]
const mk = (id, project_id, extra = {}) => ({
  session_id: id, name: id[0].toUpperCase() + id.slice(1), slug: id, project_id, state: 'active', is_processing: false,
  parent_overseer_id: null, child_minion_ids: [], ...extra,
})
const sessions = [
  mk('triage', 'ops', { child_minion_ids: ['ov'] }),
  mk('ov', 'alerts', { parent_overseer_id: 'triage', child_minion_ids: ['t1'] }),
  mk('t1', 'alerts', { parent_overseer_id: 'ov' }),
]

describe('Portfolio rows with a parent in another project (issue #2746)', () => {
  const build = () => buildPortfolioRows({
    projects, sessions, scope: 'all', collapsed: new Set(), compare: (a, b) => a.session_id.localeCompare(b.session_id),
  })
  const rowOf = (out, id) => out.rows.find((r) => r.type === 'session' && r.id === id)

  it('keeps the session a top-level row of its own project', () => {
    const out = build()
    expect(rowOf(out, 'ov').depth).toBe(1)
    expect(rowOf(out, 't1').depth).toBe(2)  // an own-project child stays nested
    expect(rowOf(out, 'triage').depth).toBe(1)
  })

  it('names the parent by its address and the parent shows its cross-project children', () => {
    const out = build()
    expect(rowOf(out, 'ov').crossParent).toEqual({ id: 'triage', name: 'Triage', address: 'ops/triage' })
    expect(rowOf(out, 'triage').crossChildren).toEqual([{ id: 'ov', name: 'Ov', address: 'alerts/ov' }])
    expect(rowOf(out, 'triage').hasChildren).toBe(false)  // no own-project children
    expect(rowOf(out, 't1').crossParent).toBeUndefined()
  })
})
