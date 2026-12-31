import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { assignSessions, sessionsInScope, projectCounts } from '@/utils/portfolioScope'
import { buildPortfolioRows } from '@/utils/portfolioHierarchy'
import { sessionMenuItems } from '@/utils/portfolioMenus'
import { buildAtAGlance } from '@/utils/atAGlance'
import { isSystem } from '@/utils/systemKind'
import { computeFilteredTotals, summarizerLine } from '@/stores/analytics'

vi.mock('@/utils/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }, getAuthToken: vi.fn(() => null) }))

const S = (id, extra = {}) => ({ session_id: id, project_id: 'p1', state: 'active', is_processing: false, name: id, created_at: '2026-01-01T00:00:00Z', ...extra })
const SYS = (id) => S(id, { project_id: 'sys', is_ephemeral: true, system_kind: 'summarizer' })
const projects = [
  { project_id: 'p1', name: 'Alpha', order: 0, session_ids: ['a'] },
  { project_id: 'sys', name: 'Summarizer', order: 9, session_ids: ['x'], system_kind: 'summarizer' },
]
const sessions = [S('a'), SYS('x'), S('e', { is_ephemeral: true })]

describe('system sessions in the Portfolio only (issue #2723)', () => {
  it('isSystem reads the own marker, not the ephemeral flag', () => {
    expect(isSystem({ system_kind: 'summarizer' })).toBe(true)
    expect(isSystem({ is_ephemeral: true })).toBe(false)
    expect(isSystem(null)).toBe(false)
  })

  it('the default assignment (At a Glance, fleet status) leaves them out', () => {
    const grouped = assignSessions(projects, sessions)
    expect([...grouped.values()].flat().map((s) => s.session_id)).toEqual(['a'])
  })

  it('the Portfolio assignment keeps system sessions and still drops ordinary ephemeral ones', () => {
    const pmap = new Map(projects.map((p) => [p.project_id, p]))
    expect(sessionsInScope('all', pmap, new Map(sessions.map((s) => [s.session_id, s]))).map((s) => s.session_id).sort()).toEqual(['a', 'x'])
    expect(projectCounts(pmap, new Map(sessions.map((s) => [s.session_id, s]))).get('sys')).toBe(1)
  })

  it('At a Glance never lists them', () => {
    const out = buildAtAGlance({ projects, sessions: [{ ...SYS('x'), state: 'error' }], isUnread: () => true, attention: {} })
    expect(JSON.stringify(out)).not.toContain('"x"')
  })

  it('rows carry the system marker on the group and the session', () => {
    const { rows } = buildPortfolioRows({ projects, sessions, scope: 'all', collapsed: new Set(), compare: (a, b) => a.session_id.localeCompare(b.session_id) })
    expect(rows.find((r) => r.type === 'group' && r.id === 'sys').systemKind).toBe('summarizer')
    expect(rows.find((r) => r.type === 'session' && r.id === 'x').systemKind).toBe('summarizer')
    expect(rows.find((r) => r.type === 'group' && r.id === 'p1').systemKind).toBeUndefined()
  })

  it('the session menu of a system session offers only open, show, select, start/restart/stop and reset', () => {
    const keys = sessionMenuItems(SYS('x'), { selectable: true }).filter((i) => !i.divider && !i.heading).map((i) => i.key)
    expect(keys).toEqual(expect.arrayContaining(['open', 'show-turn', 'select', 'restart', 'stop', 'reset']))
    for (const forbidden of ['edit', 'manage', 'new-from-config', 'permission-mode']) expect(keys).not.toContain(forbidden)
    expect(keys.some((k) => k.startsWith('gmove') || k === 'gnew')).toBe(false)
    expect(sessionMenuItems(S('a'), {}).map((i) => i.key)).toContain('manage')
  })
})

describe('analytics summarizer line (issue #2723)', () => {
  const row = (id, extra = {}) => ({ session_id: id, session_name: id, model: 'claude-haiku-5-5', input_tokens: 10, output_tokens: 5, cache_write_tokens: 1, cache_read_tokens: 2, estimated_cost_usd: 0.5, turn_count: 2, last_active: 100, rates_known: true, ...extra })
  const rows = [row('a', { model: 'claude-sonnet-5-5', estimated_cost_usd: 1 }), row('s1', { system_kind: 'summarizer' }), row('s2', { system_kind: 'summarizer', last_active: 200 })]

  it('folds the system rows into one line', () => {
    const line = summarizerLine(rows)
    expect(line).toMatchObject({ session_name: 'Summarizer', session_count: 2, turn_count: 4, input_tokens: 20, estimated_cost_usd: 1, last_active: 200, model: 'claude-haiku-5-5' })
    expect(summarizerLine([row('a')])).toBeNull()
  })

  it('totals include the spend but the summarizer is neither a session nor the top spender', () => {
    const totals = computeFilteredTotals([row('a', { estimated_cost_usd: 0.1 }), row('s1', { system_kind: 'summarizer', estimated_cost_usd: 5 })])
    expect(totals.estimated_cost_usd).toBeCloseTo(5.1)
    expect(totals.session_count).toBe(1)
    expect(totals.top_session.session_id).toBe('a')
  })
})

describe('project store keeps system projects out of every list', () => {
  beforeEach(() => setActivePinia(createPinia()))
  it('splits fetched, updated and deleted projects', async () => {
    const { useProjectStore } = await import('@/stores/project')
    const { api } = await import('@/utils/api')
    api.get.mockResolvedValue({ projects })
    const store = useProjectStore()
    await store.fetchProjects()
    expect([...store.projects.keys()]).toEqual(['p1'])
    expect(store.orderedProjects.map((p) => p.project_id)).toEqual(['p1'])
    expect(store.portfolioOrderedProjects.map((p) => p.project_id)).toEqual(['p1', 'sys'])
    expect(store.getProject('sys').name).toBe('Summarizer')
    store.updateProjectLocal('sys', { ...projects[1], name: 'Summarizer 2' })
    expect(store.projects.has('sys')).toBe(false)
    expect(store.getProject('sys').name).toBe('Summarizer 2')
    store.removeProjectLocal('sys')
    expect(store.getProject('sys')).toBeUndefined()
  })
})
