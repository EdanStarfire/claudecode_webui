import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))
import { apiGet } from '@/utils/api'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { MAX_LOADED_STINTS } from '@/utils/portfolioWindows'

// Issue #2537: runs=current, resets in the entry, expanding one earlier run, caps, live reset.
const DAY = 86400
const nowS = () => Date.now() / 1000
const err = (status, detail) => Object.assign(new Error('x'), { status, data: { detail } })
const resetRow = (daysAgo, run, extra = {}) => ({ at: nowS() - daysAgo * DAY, kind: 'reset', source: 'owner', boundary: true, run, ...extra })
const sess = (id, extra = {}) => ({
  session_id: id, created_at: nowS() - 80 * DAY, first_seen_at: nowS() - 80 * DAY, has_lifecycle_rows: true,
  stints: [{ type: 'processing', start: nowS() - 2 * DAY, end: nowS() - 2 * DAY + 600 }],
  resets: [resetRow(30, 2), resetRow(20, 3), resetRow(10, 4), resetRow(5, 5), resetRow(3, 6)],
  reset_count: 5, run: 6, run_started_at: nowS() - 3 * DAY, resets_truncated: false, ...extra,
})
const ok = (sessions) => ({ server_time: nowS(), sessions })
const want = () => ({ from: Date.now() - 17 * DAY * 1000, to: Date.now() })

let store
beforeEach(async () => {
  setActivePinia(createPinia())
  store = usePortfolioStintsStore()
  apiGet.mockReset()
  apiGet.mockResolvedValue(ok([sess('a')]))
  await store.load({ want: want() })
  apiGet.mockClear()
})

describe('portfolioStints: runs (issue #2537)', () => {
  it('base requests ask for the current run only and keep the run fields', async () => {
    store.reset()
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ want: want() })
    expect(apiGet.mock.calls[0][1].params.runs).toBe('current')
    const e = store.byId.get('a')
    expect([e.resetCount, e.run, e.resets.length]).toEqual([5, 6, 5])
    expect(e.runStartMs).toBeCloseTo((nowS() - 3 * DAY) * 1000, -4)
  })

  it('expands one earlier run with its own request (session_id, runs=all, the run span)', async () => {
    apiGet.mockResolvedValue(ok([sess('a', { stints: [{ type: 'paused', start: nowS() - 25 * DAY, end: nowS() - 24 * DAY }] })]))
    const res = await store.expandRun('a', 2) // run 2 = 30 d .. 20 d ago
    expect(res).toEqual({ ok: true })
    const p = apiGet.mock.calls[0][1].params
    expect([p.session_id, p.runs]).toEqual(['a', 'all'])
    expect(p.until - p.since).toBeGreaterThanOrEqual(10 * DAY)
    expect(p.until - p.since).toBeLessThanOrEqual(10 * DAY + 2)
    expect(store.getRun('a', 2).stints).toHaveLength(1)
    expect(store.byId.get('a').stints).toHaveLength(1) // the base is untouched
    store.collapseRun('a', 2)
    expect(store.getRun('a', 2)).toBeNull()
  })

  it('a second click on an expanded run does not refetch', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.expandRun('a', 2)
    apiGet.mockClear()
    await store.expandRun('a', 2)
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('caps: 3 per session (least recently used collapses first)', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    for (const n of [1, 2, 3]) await store.expandRun('a', n)
    await store.expandRun('a', 2) // touch 2: 1 is now the least recently used
    await store.expandRun('a', 4)
    expect([1, 2, 3, 4].map((n) => !!store.getRun('a', n))).toEqual([false, true, true, true])
  })

  it('caps: 6 per page across sessions', async () => {
    store.reset()
    const many = ['a', 'b', 'c', 'd'].map((id) => sess(id))
    apiGet.mockResolvedValue(ok(many))
    await store.load({ want: want() })
    for (const id of ['a', 'b', 'c', 'd']) for (const n of [2, 3]) {
      apiGet.mockResolvedValueOnce(ok([sess(id)]))
      await store.expandRun(id, n)
    }
    const total = [...store.runsById.values()].reduce((c, per) => c + per.size, 0)
    expect(total).toBe(6)
    expect(store.getRun('a', 2)).toBeNull() // the oldest used went first
    expect(store.getRun('d', 3)).not.toBeNull()
  })

  it('nothing older than 90 days is requested', async () => {
    store.reset()
    apiGet.mockResolvedValue(ok([sess('a', { resets: [resetRow(100, 2), resetRow(80, 3)], reset_count: 2, run: 3 })]))
    await store.load({ want: want() })
    apiGet.mockClear()
    const r = await store.expandRun('a', 2)
    expect(r).toEqual({ ok: false, reason: 'too_old' })
    expect(apiGet).not.toHaveBeenCalled()
    expect(store.notice.text).toMatch(/older than 90 days/)
  })

  it('the shared stint cap refuses an expansion that cannot fit (nothing else to collapse)', async () => {
    const huge = Array.from({ length: MAX_LOADED_STINTS + 1 }, (_, i) => ({ type: 'processing', start: nowS() - 25 * DAY + i, end: nowS() - 25 * DAY + i + 0.5 }))
    apiGet.mockResolvedValue(ok([sess('a', { stints: huge })]))
    const r = await store.expandRun('a', 2)
    expect(r).toEqual({ ok: false, reason: 'no_room' })
    expect(store.getRun('a', 2)).toBeNull()
    expect(store.notice.text).toBe('Not enough room to show this run. Collapse another run first.')
  })

  it('the cap collapses the oldest used other run before refusing', async () => {
    const big = Array.from({ length: MAX_LOADED_STINTS - 10 }, (_, i) => ({ type: 'processing', start: nowS() - 25 * DAY + i, end: nowS() - 25 * DAY + i + 0.5 }))
    apiGet.mockResolvedValueOnce(ok([sess('a', { stints: big })]))
    await store.expandRun('a', 2)
    apiGet.mockResolvedValueOnce(ok([sess('a', { stints: big })]))
    const r = await store.expandRun('a', 3)
    expect(r.ok).toBe(true)
    expect(store.getRun('a', 2)).toBeNull()
    expect(store.getRun('a', 3)).not.toBeNull()
  })

  it('a 413 for one run shows the notice, no bisect', async () => {
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large', limit: 'stints' }))
    const r = await store.expandRun('a', 2)
    expect(r).toEqual({ ok: false, reason: 'too_large' })
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.notice.text).toMatch(/Too many stints in run 2/)
  })

  it('an unknown run, and a scope change, drop expansions', async () => {
    expect(await store.expandRun('a', 9)).toEqual({ ok: false, reason: 'unknown' })
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.expandRun('a', 2)
    store.reset()
    expect(store.runsById.size).toBe(0)
  })

  it('zoom in refetches expanded runs at the finer resolution; zoom out does not', async () => {
    store.reset()
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ want: want(), res: 600_000 })
    await store.expandRun('a', 2)
    expect(store.getRun('a', 2).res).toBe(600_000)
    apiGet.mockClear()
    await store.ensureRange(store.lastWant, 1_800_000)
    expect(apiGet).not.toHaveBeenCalled()
    await store.ensureRange(store.lastWant, 30_000)
    await vi.waitFor(() => expect(store.getRun('a', 2).res).toBe(30_000))
    expect(apiGet.mock.calls.some((c) => c[1].params.session_id === 'a' && c[1].params.resolution_ms === 30_000)).toBe(true)
  })

  it('a live reset adds a boundary tick and run + 1, drops nothing, then reconciles', async () => {
    const before = store.byId.get('a')
    const at = Date.now()
    store.applyReset('a', at)
    const e = store.byId.get('a')
    expect(e.run).toBe(before.run + 1)
    expect(e.resetCount).toBe(before.resetCount + 1)
    expect(e.runStartMs).toBe(at)
    expect(e.resets.at(-1)).toMatchObject({ atMs: at, boundary: true, source: 'owner', run: before.run + 1 })
    expect(e.stints).toEqual(before.stints)
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalled()) // reconcile
  })

  it('a live reset of a session that is not loaded is a no-op', () => {
    store.applyReset('zzz', Date.now())
    expect(store.byId.has('zzz')).toBe(false)
    expect(apiGet).not.toHaveBeenCalled()
  })
})
