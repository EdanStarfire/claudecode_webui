import { describe, it, expect, vi } from 'vitest'
import { createPortfolioFleet } from '@/composables/usePortfolioFleet'

function make({ projects = {}, snapshot = async () => ({ stopped_session_ids: [], processing_session_ids: [] }) } = {}) {
  const sessions = new Map()
  for (const [pid, ids] of Object.entries(projects)) ids.forEach((id) => sessions.set(id, { session_id: id, state: 'terminated', name: id }))
  const legionStore = {
    getFleetSnapshot: vi.fn(snapshot),
    clearFleetStopped: vi.fn().mockResolvedValue({}),
    recordFleetStopped: vi.fn().mockResolvedValue({}),
    haltAll: vi.fn(),
  }
  const fleet = createPortfolioFleet({
    legionStore,
    sessionStore: { getSession: (id) => sessions.get(id), startSession: vi.fn() },
    queueStore: { enqueueMessage: vi.fn() },
    projectStore: { getProject: (id) => (projects[id] ? { project_id: id, name: id, session_ids: projects[id] } : null) },
    uiStore: { resumeBatchSize: 10, resumeBatchDelaySeconds: 5 },
    toasts: { push: vi.fn() },
    confirm: { ask: vi.fn() },
  })
  return { fleet, legionStore, sessions }
}

describe('fleet snapshot loading', () => {
  it('reads at most 4 projects at a time', async () => {
    let inflight = 0
    let peak = 0
    const ids = Array.from({ length: 11 }, (_, i) => `p${i}`)
    const { fleet, legionStore } = make({
      projects: Object.fromEntries(ids.map((id) => [id, [`${id}s`]])),
      snapshot: async () => {
        inflight++
        peak = Math.max(peak, inflight)
        await new Promise((r) => setTimeout(r, 5))
        inflight--
        return { stopped_session_ids: [], processing_session_ids: [] }
      },
    })
    await fleet.loadSnapshots(ids)
    expect(legionStore.getFleetSnapshot).toHaveBeenCalledTimes(11)
    expect(peak).toBe(4)
  })

  it('a failed read is unknown (null), never 0, and does not affect the other projects', async () => {
    const { fleet } = make({
      projects: { a: ['a1'], b: ['b1'] },
      snapshot: async (id) => { if (id === 'a') throw new Error('down'); return { stopped_session_ids: ['b1'], processing_session_ids: [] } },
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await fleet.loadSnapshots(['a', 'b'])
    spy.mockRestore()
    expect(fleet.resumeCount('a')).toBeNull()
    expect(fleet.resumeCount('b')).toBe(1)
    expect(fleet.resumeCount('never-loaded')).toBeNull()
  })

  it('the resume count prunes deleted sessions and skips active ones', async () => {
    const { fleet, sessions } = make({
      projects: { a: ['s1', 's2', 's3'] },
      snapshot: async () => ({ stopped_session_ids: ['s1', 's2', 's3', 'ghost'], processing_session_ids: [] }),
    })
    sessions.get('s3').state = 'starting'
    await fleet.loadSnapshots(['a'])
    expect(fleet.resumeCount('a')).toBe(2)
  })

  it('the stop count follows the engine rule (not TERMINATED)', () => {
    const { fleet, sessions } = make({ projects: { a: ['s1', 's2', 's3'] } })
    sessions.get('s1').state = 'active'
    sessions.get('s2').state = 'error'
    expect(fleet.stopCount('a')).toBe(2)
  })
})
