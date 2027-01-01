import { describe, it, expect } from 'vitest'
import { buildParentTargets } from '../parentTargets'

const P = [
  { project_id: 'p1', name: 'Alerts', order: 1 },
  { project_id: 'p2', name: 'Ops', order: 0 },
]
const S = (id, project_id, extra = {}) => ({ session_id: id, name: id, project_id, child_minion_ids: [], parent_overseer_id: null, ...extra })

describe('buildParentTargets (issue #2746)', () => {
  const sessions = [
    S('ov', 'p1', { child_minion_ids: ['t1'] }),
    S('t1', 'p1', { parent_overseer_id: 'ov', child_minion_ids: ['t2'] }),
    S('t2', 'p1', { parent_overseer_id: 't1' }),
    S('triage', 'p2'),
    S('temp', 'p2', { is_ephemeral: true }),
    S('sys', 'p2', { system_kind: 'summarizer' }),
  ]
  const subject = sessions[0]

  it('lists every project, the own one first, with the sessions as a tree', () => {
    const { groups } = buildParentTargets({ subject, sessions, projects: P })
    expect(groups.map((g) => [g.projectName, g.own])).toEqual([['Alerts', true], ['Ops', false]])
    expect(groups[0].items.map((i) => [i.id, i.depth])).toEqual([['ov', 0], ['t1', 1], ['t2', 2]])
  })

  it('keeps refused entries visible with the reason: itself, below it, ephemeral, system', () => {
    const { groups } = buildParentTargets({ subject, sessions, projects: P })
    const all = Object.fromEntries(groups.flatMap((g) => g.items).map((i) => [i.id, i]))
    expect(all.ov.reason).toMatch(/itself/)
    expect(all.t1.reason).toMatch(/loop/)
    expect(all.t2.disabled).toBe(true)
    expect(all.temp.reason).toMatch(/Ephemeral and system/)
    expect(all.triage.disabled).toBe(false)
    expect(groups.flatMap((g) => g.items).some((i) => i.id === 'sys')).toBe(false)
  })

  it('marks the current parent and roots a session whose parent is in another project', () => {
    const child = S('c', 'p1', { parent_overseer_id: 'triage' })
    const out = buildParentTargets({ subject: child, sessions: [...sessions, child], projects: P })
    expect(out.groups[0].items.find((i) => i.id === 'c').depth).toBe(0)
    const triage = out.groups.flatMap((g) => g.items).find((i) => i.id === 'triage')
    expect(triage.current).toBe(true)
  })
})
