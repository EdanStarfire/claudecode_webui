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

describe('portfolioStints store: history rebuild (issue #2437)', () => {
  const rb = (extra = {}) => ({ state: 'running', sessions_total: 12, sessions_done: 3, sessions_unrebuildable: 1, generation: 4, ...extra })

  it('parses history_rebuild and per-session history; absent fields degrade to idle/unknown', async () => {
    apiGet.mockResolvedValueOnce({ ...ok([sess('a', { history: { coverage: 'rebuilding', covered_from: 50, reason: 'x' } }), sess('b')]), history_rebuild: rb() })
    await store.load({})
    expect(store.historyRebuild).toEqual({ state: 'running', total: 12, done: 3, unrebuildable: 1, generation: 4 })
    expect(store.byId.get('a').history).toEqual({ coverage: 'rebuilding', coveredFromMs: 50000, reason: 'x' })
    expect(store.byId.get('b').history).toEqual({ coverage: 'unknown', coveredFromMs: null, reason: null })
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    expect(store.historyRebuild.state).toBe('idle')
    apiGet.mockResolvedValueOnce({ ...ok([]), history_rebuild: { state: 'bogus', sessions_total: -3 } })
    await store.load({})
    expect(store.historyRebuild).toMatchObject({ state: 'idle', total: 0, generation: null })
  })

  it('refresh() is silent: no loading flip, same scope, replaces the base', async () => {
    apiGet.mockResolvedValueOnce({ ...ok([sess('a')]), history_rebuild: rb() })
    await store.load({ projectId: 'p1' })
    const seen = []
    const stop = store.$subscribe(() => seen.push(store.status))
    apiGet.mockResolvedValueOnce({ ...ok([sess('a', { stints: [] }), sess('c')]), history_rebuild: rb({ generation: 5 }) })
    await store.refresh()
    stop()
    expect(seen).not.toContain('loading')
    expect(store.status).toBe('ready')
    expect(apiGet.mock.calls[1][1].params.project_id).toBe('p1')
    expect([...store.byId.keys()]).toEqual(['a', 'c'])
    expect(store.baseGeneration).toBe(5)
  })

  it('refresh() keeps an overlay transition that happened while it was in flight', async () => {
    apiGet.mockResolvedValueOnce(ok([sess('a', { stints: [] })]))
    await store.load({})
    let resolve
    apiGet.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    const p = store.refresh()
    store.recordTransition('a', { prevKey: 'idle', nextKey: 'processing', atMs: 1000 })
    resolve(ok([sess('a', { stints: [] }), sess('b')]))
    await p
    expect(store.byId.get('a').stints).toHaveLength(1)
    expect(store.byId.get('a').stints[0]).toMatchObject({ type: 'processing', endMs: null })
    expect(store.byId.has('b')).toBe(true)
  })

  it('refresh() ignores a response overtaken by a scope change or a newer refresh; errors are silent', async () => {
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    let r1
    apiGet.mockReturnValueOnce(new Promise((r) => { r1 = r }))
    const p1 = store.refresh()
    apiGet.mockResolvedValueOnce(ok([sess('p2only')]))
    await store.load({ projectId: 'p2' })
    r1(ok([sess('stale')]))
    await p1
    expect([...store.byId.keys()]).toEqual(['p2only'])
    apiGet.mockRejectedValueOnce(new Error('net'))
    await expect(store.refresh()).resolves.toBeUndefined()
    expect(store.status).toBe('ready')
    expect(store.notice).toBeNull()
  })

  it('refresh() keeps the 413 notice of a partial load and does nothing before ready', async () => {
    await store.refresh()
    expect(apiGet).not.toHaveBeenCalled()
    apiGet.mockRejectedValueOnce(err(413, { code: 'response_too_large' })).mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.refresh()
    expect(store.status).toBe('partial')
    expect(store.notice.text).toMatch(/last 7 days/)
    const p = apiGet.mock.calls[2][1].params
    expect(Math.round((p.until - p.since) / 86400)).toBe(FALLBACK_DAYS)
  })

  it('fetchRebuild() normalizes the light endpoint and returns null on error', async () => {
    apiGet.mockResolvedValueOnce({ history_rebuild: rb() })
    expect(await store.fetchRebuild()).toMatchObject({ state: 'running', done: 3 })
    expect(apiGet).toHaveBeenLastCalledWith('/api/portfolio/history-rebuild')
    apiGet.mockRejectedValueOnce(new Error('x'))
    expect(await store.fetchRebuild()).toBeNull()
  })
})
