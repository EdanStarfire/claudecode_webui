import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))
import { apiGet } from '@/utils/api'
import { usePortfolioStintsStore, FALLBACK_DAYS } from '@/stores/portfolioStints'

const err = (status, detail) => Object.assign(new Error('x'), { status, data: { detail } })
const ok = (sessions = [], server_time = Date.now() / 1000) => ({ server_time, since: 1, until: 2, sessions })
const sess = (id, extra = {}) => ({
  session_id: id, created_at: 100, first_seen_at: 200, has_lifecycle_rows: true,
  stints: [{ type: 'paused', start: 300, end: null }], ...extra,
})

let store
beforeEach(() => {
  setActivePinia(createPinia())
  store = usePortfolioStintsStore()
  vi.clearAllMocks()
})

describe('portfolioStints store', () => {
  it('loads the 17-day window with epoch-second params and project scope', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ projectId: 'p1' })
    const [url, { params }] = apiGet.mock.calls[0]
    expect(url).toBe('/api/portfolio/stints')
    expect(params.project_id).toBe('p1')
    expect((params.until - params.since) / 86400).toBeGreaterThanOrEqual(17)
    expect(store.status).toBe('ready')
    expect(store.byId.get('a').stints[0]).toMatchObject({ type: 'paused', startMs: 300000, endMs: null })
  })

  it('T5: 413 on All retries once with 7 days and says so', async () => {
    apiGet.mockRejectedValueOnce(err(413, { code: 'response_too_large' })).mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    expect(apiGet).toHaveBeenCalledTimes(2)
    const p = apiGet.mock.calls[1][1].params
    expect(Math.round((p.until - p.since) / 86400)).toBe(FALLBACK_DAYS)
    expect(store.status).toBe('partial')
    expect(store.notice.text).toMatch(/last 7 days/)
    expect(store.notice.text).toMatch(/Pick a project/)
  })

  it('T5: 413 on a project does not retry; track stays empty with a notice', async () => {
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large' }))
    await store.load({ projectId: 'p1' })
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('unavailable')
    expect(store.notice.retry).toBe(false)
    expect(store.byId.size).toBe(0)
  })

  it('413 on the retry stops without a third call', async () => {
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large' }))
    await store.load({})
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('unavailable')
  })

  it('T5: 503 -> unavailable with Retry; retry succeeds', async () => {
    apiGet.mockRejectedValueOnce(err(503, { code: 'audit_unavailable' })).mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    expect(store.status).toBe('unavailable')
    expect(store.notice.retry).toBe(true)
    await store.retry()
    expect(store.status).toBe('ready')
    expect(store.notice).toBeNull()
  })

  it('network errors are caught', async () => {
    apiGet.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(store.load({})).resolves.toBeUndefined()
    expect(store.status).toBe('unavailable')
  })

  it('ignores a stale scope response', async () => {
    let resolveA
    apiGet.mockImplementationOnce(() => new Promise((r) => { resolveA = r }))
    apiGet.mockResolvedValueOnce(ok([sess('b')]))
    const a = store.load({ projectId: 'pa' })
    await store.load({ projectId: 'pb' })
    resolveA(ok([sess('a')]))
    await a
    expect([...store.byId.keys()]).toEqual(['b'])
  })

  it('AC9: server offset is derived from server_time and midpoint', async () => {
    const skew = 3600
    apiGet.mockResolvedValue(ok([], Date.now() / 1000 + skew))
    await store.load({})
    expect(store.offsetMs).toBeGreaterThan(skew * 1000 - 500)
    expect(store.offsetMs).toBeLessThan(skew * 1000 + 500)
    expect(Math.abs(store.alignedNow() - (Date.now() + skew * 1000))).toBeLessThan(500)
  })

  it('live overlay works without a base and reconcile replaces it', async () => {
    apiGet.mockRejectedValueOnce(err(503, { code: 'audit_unavailable' }))
    await store.load({})
    store.recordTransition('a', { prevKey: 'idle', nextKey: 'processing', atMs: 5000 })
    expect(store.byId.get('a').stints).toEqual([{ type: 'processing', startMs: 5000, endMs: null, inferred: false }])
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.reconcile()
    expect(store.byId.get('a').stints[0].type).toBe('paused')
    expect(store.byId.get('a').stints).toHaveLength(1)
  })

  it('reconcile keeps the old base while loading and does nothing when idle', async () => {
    await store.reconcile()
    expect(apiGet).not.toHaveBeenCalled()
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    apiGet.mockRejectedValueOnce(err(503, { code: 'audit_unavailable' }))
    await store.reconcile()
    expect(store.byId.has('a')).toBe(true)
  })
})
