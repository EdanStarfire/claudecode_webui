import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))
import { apiGet } from '@/utils/api'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'

// Issue #2546: resolution_ms on every request, coverage per resolution, zoom-in refetch.
const DAY = 86400
const err = (status, detail) => Object.assign(new Error('x'), { status, data: { detail } })
const ok = (sessions = []) => ({ server_time: Date.now() / 1000, sessions })
const sess = (id, stints = [{ type: 'processing', start: 300, end: 400 }]) => ({
  session_id: id, created_at: 100, first_seen_at: 200, has_lifecycle_rows: true, stints,
})
const want = (fromDays, toDays = 0) => ({ from: Date.now() - fromDays * DAY * 1000, to: Date.now() - toDays * DAY * 1000 })
const resOf = (call) => call[1].params.resolution_ms

let store
beforeEach(() => {
  setActivePinia(createPinia())
  store = usePortfolioStintsStore()
  apiGet.mockReset()
})

describe('portfolioStints: resolution_ms (issue #2546)', () => {
  it('every request carries resolution_ms, 0 by default', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({})
    expect(resOf(apiGet.mock.calls[0])).toBe(0)
  })

  it('load / ensureRange send the needed res and coverage entries record it', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ want: want(17), res: 600_000 })
    expect(resOf(apiGet.mock.calls[0])).toBe(600_000)
    expect(store.coverage.every((c) => c.res === 600_000)).toBe(true)
    expect(store.byId.get('a').stints[0].res).toBe(600_000)
  })

  it('zoom in refetches what is covered only coarsely; zoom out never refetches', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ want: want(17), res: 600_000 })
    const w = store.lastWant
    apiGet.mockClear()
    await store.ensureRange(w, 1_800_000) // zoom out: finer data is adequate
    expect(apiGet).not.toHaveBeenCalled()
    await store.ensureRange(w, 30_000) // zoom in: refetch
    expect(apiGet).toHaveBeenCalled()
    expect(resOf(apiGet.mock.calls[0])).toBe(30_000)
    expect(store.coverage.some((c) => c.res === 30_000)).toBe(true)
    apiGet.mockClear()
    await store.ensureRange(w, 30_000)
    expect(apiGet).not.toHaveBeenCalled()
    await store.ensureRange(w, 600_000) // back out again: still adequate
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('a response at a res that is no longer needed is applied tagged, then the finer window is fetched', async () => {
    let first
    apiGet.mockImplementationOnce(() => new Promise((r) => { first = r }))
    const loading = store.load({ want: want(17), res: 600_000 })
    store.ensureRange(want(17), 0) // zoom in while in flight
    first(ok([sess('a')]))
    apiGet.mockResolvedValue(ok([sess('a')]))
    await loading
    await store.ensureRange(want(17), 0)
    const resList = apiGet.mock.calls.map(resOf)
    expect(resList[0]).toBe(600_000)
    expect(resList.slice(1).every((r) => r === 0)).toBe(true)
    expect(resList.length).toBeGreaterThan(1)
    expect(store.coverage.some((c) => c.res === 0)).toBe(true)
  })

  it('refresh and reconcile refetch at the CURRENT res', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ want: want(17), res: 120_000 })
    apiGet.mockClear()
    await store.refresh()
    expect(apiGet.mock.calls.length).toBeGreaterThan(0)
    expect(apiGet.mock.calls.every((c) => resOf(c) === 120_000)).toBe(true)
    apiGet.mockClear()
    await store.ensureRange(store.lastWant, 600_000)
    await store.reconcile()
    expect(apiGet.mock.calls.every((c) => resOf(c) === 600_000)).toBe(true)
  })

  it('413 copy: sessions vs stints', async () => {
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large', limit: 'sessions' }))
    await store.load({})
    expect(store.notice.text).toBe('Too many sessions in this scope (limit 1,000). Pick a project.')
    store.reset()
    apiGet.mockReset()
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large', limit: 'stints' }))
    await store.load({})
    expect(store.notice.text).toMatch(/^Too many stints for .*, even merged\. Pick a project or use a shorter range\.$/)
  })

  it('a too-large range blocks the same or a finer need, a coarser need may still fit', async () => {
    const cutoff = Date.now() / 1000 - 8.5 * DAY
    apiGet.mockImplementation(async (_u, { params }) => {
      if (params.since < cutoff) throw err(413, { code: 'response_too_large', limit: 'stints' })
      return ok([sess('a')])
    })
    await store.load({ want: want(17), res: 600_000 })
    expect(store.status).toBe('partial')
    expect(store.tooLargeRanges.every((r) => r.res === 600_000)).toBe(true)
    apiGet.mockClear()
    await store.ensureRange(store.lastWant, 0) // finer: the too-large part stays blocked, the rest refetches
    expect(apiGet.mock.calls.every((c) => c[1].params.since >= cutoff - 1)).toBe(true)
    apiGet.mockClear()
    await store.ensureRange(store.lastWant, 1_800_000) // coarser than the failed one: tried
    expect(apiGet.mock.calls.some((c) => c[1].params.since < cutoff)).toBe(true)
  })

  it('merged stints keep their hull data from the API', async () => {
    apiGet.mockResolvedValue(ok([sess('a', [{ type: 'processing', start: 300, end: 9000, merged: true, count: 12, total_s: 4800 }])]))
    await store.load({ want: want(17), res: 600_000 })
    expect(store.byId.get('a').stints[0]).toMatchObject({ merged: true, count: 12, totalMs: 4_800_000 })
  })
})
