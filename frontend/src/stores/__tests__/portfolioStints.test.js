import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))
import { apiGet } from '@/utils/api'
import { usePortfolioStintsStore, MAX_BISECT_REQUESTS } from '@/stores/portfolioStints'
import { MAX_LOADED_STINTS } from '@/utils/portfolioWindows'

const DAY = 86400
const err = (status, detail) => Object.assign(new Error('x'), { status, data: { detail } })
const ok = (sessions = [], server_time = Date.now() / 1000) => ({ server_time, since: 1, until: 2, sessions })
const sess = (id, extra = {}) => ({
  session_id: id, created_at: 100, first_seen_at: 200, has_lifecycle_rows: true,
  stints: [{ type: 'paused', start: 300, end: null }], ...extra,
})
const nowS = () => Date.now() / 1000
const span = (call) => (call[1].params.until - call[1].params.since) / DAY
const wantDays = (fromDays, toDays) => ({ from: Date.now() - fromDays * DAY * 1000, to: Date.now() - toDays * DAY * 1000 })

let store
beforeEach(() => {
  setActivePinia(createPinia())
  store = usePortfolioStintsStore()
  vi.clearAllMocks()
  apiGet.mockReset()
})

describe('portfolioStints store: first load', () => {
  it('loads the 17-day window with epoch-second params and project scope', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({ projectId: 'p1' })
    expect(apiGet).toHaveBeenCalledTimes(1)
    const [url, { params }] = apiGet.mock.calls[0]
    expect(url).toBe('/api/portfolio/stints')
    expect(params.project_id).toBe('p1')
    expect(span(apiGet.mock.calls[0])).toBeGreaterThanOrEqual(17)
    expect(store.status).toBe('ready')
    expect(store.coverage).toHaveLength(1)
    expect(store.byId.get('a').stints[0]).toMatchObject({ type: 'paused', startMs: 300000, endMs: null })
  })

  it('503 -> unavailable with Retry; retry succeeds', async () => {
    apiGet.mockRejectedValueOnce(err(503, { code: 'audit_unavailable' })).mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    expect(store.status).toBe('unavailable')
    expect(store.notice.retry).toBe(true)
    expect(store.notice.text).toMatch(/audit not available/)
    await store.retry()
    expect(store.status).toBe('ready')
    expect(store.notice).toBeNull()
  })

  it('network errors are caught', async () => {
    apiGet.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(store.load({})).resolves.toBeUndefined()
    expect(store.status).toBe('unavailable')
  })

  it('413 bisects the range, newest half first, and fills it from the halves', async () => {
    apiGet.mockRejectedValueOnce(err(413, { code: 'response_too_large', limit: 'stints' }))
      .mockResolvedValueOnce(ok([sess('a')])).mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    expect(apiGet).toHaveBeenCalledTimes(3)
    const [full, newest, oldest] = apiGet.mock.calls.map((c) => c[1].params)
    expect(Math.abs(newest.until - full.until)).toBeLessThanOrEqual(1)
    expect(newest.since).toBeGreaterThan(full.since)
    expect(Math.abs(oldest.until - newest.since)).toBeLessThanOrEqual(1)
    expect(store.status).toBe('ready')
    expect(store.tooLargeRanges).toEqual([])
    expect(store.coverage).toHaveLength(1)
  })

  it('a range that stays too large stops after the bisect budget with a notice', async () => {
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large', limit: 'stints' }))
    await store.load({ projectId: 'p1' })
    expect(apiGet.mock.calls.length).toBeLessThanOrEqual(MAX_BISECT_REQUESTS + 1)
    expect(store.status).toBe('unavailable')
    expect(store.tooLargeRanges.length).toBeGreaterThan(0)
    expect(store.notice.text).toMatch(/Too many stints for .*Pick a project or use a shorter range/)
    expect(store.notice.retry).toBe(false)
    expect(store.byId.size).toBe(0)
    const before = apiGet.mock.calls.length
    await store.ensureRange(store.lastWant)
    expect(apiGet.mock.calls.length).toBe(before) // never auto-retried
  })

  it('413 with limit=sessions fails the range at once (no bisect)', async () => {
    apiGet.mockRejectedValue(err(413, { code: 'response_too_large', limit: 'sessions' }))
    await store.load({})
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.tooLargeRanges).toHaveLength(1)
    expect(store.status).toBe('unavailable')
  })

  it('a first load with a partly too large range is partial', async () => {
    const cutoff = nowS() - 8.5 * DAY
    apiGet.mockImplementation(async (_u, { params }) => {
      if (params.since < cutoff) throw err(413, { code: 'response_too_large', limit: 'stints' })
      return ok([sess('a')])
    })
    await store.load({})
    expect(store.status).toBe('partial')
    expect(store.tooLargeRanges.length).toBeGreaterThan(0)
    expect(store.notice.text).toMatch(/Too many stints/)
    expect(store.byId.has('a')).toBe(true)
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

  it('scope change drops the previous scope before the first request', async () => {
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    let seen = null
    apiGet.mockImplementationOnce(async () => { seen = { size: store.byId.size, cov: store.coverage.length }; return ok([sess('b')]) })
    await store.load({ projectId: 'p2' })
    expect(seen).toEqual({ size: 0, cov: 0 })
    expect([...store.byId.keys()]).toEqual(['b'])
  })
})

describe('portfolioStints store: windows', () => {
  beforeEach(async () => {
    apiGet.mockResolvedValue(ok([sess('a', { created_at: nowS() - 200 * DAY, first_seen_at: nowS() - 200 * DAY })]))
    await store.load({})
    apiGet.mockClear()
  })

  it('pan back 60 days fetches only the missing ranges, a repeat fetches nothing', async () => {
    const want = wantDays(77, 14)
    await store.ensureRange(want)
    expect(apiGet.mock.calls.length).toBeLessThanOrEqual(3)
    expect(apiGet.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const c of apiGet.mock.calls) {
      expect(span(c)).toBeLessThanOrEqual(30.01)
      expect(c[1].params.since * 1000).toBeGreaterThanOrEqual(want.from - 1000)
    }
    expect(store.status).toBe('ready')
    apiGet.mockClear()
    await store.ensureRange(want)
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('All from the 17-day base is three requests of at most 30 days', async () => {
    await store.ensureRange(wantDays(90, 0))
    expect(apiGet).toHaveBeenCalledTimes(3)
    for (const c of apiGet.mock.calls) expect(span(c)).toBeLessThanOrEqual(30.01)
    const ranges = apiGet.mock.calls.map((c) => [c[1].params.since, c[1].params.until]).sort((a, b) => a[0] - b[0])
    expect(ranges[0][0] * 1000).toBeLessThanOrEqual(Date.now() - 89.9 * DAY * 1000)
    expect(store.tooLargeRanges).toEqual([])
  })

  it('never has two requests in flight', async () => {
    let live = 0
    let max = 0
    apiGet.mockImplementation(async () => {
      live++; max = Math.max(max, live)
      await new Promise((r) => setTimeout(r, 5))
      live--
      return ok([sess('a')])
    })
    await Promise.all([store.ensureRange(wantDays(40, 14)), store.ensureRange(wantDays(60, 14)), store.ensureRange(wantDays(90, 14))])
    expect(max).toBe(1)
  })

  it('extra windows never change status and show up in loadingRanges while in flight', async () => {
    const seen = []
    const stop = store.$subscribe(() => seen.push(store.status))
    let loadingDuring = 0
    apiGet.mockImplementation(async () => { loadingDuring = store.loadingRanges.length; return ok([sess('a')]) })
    await store.ensureRange(wantDays(50, 14))
    stop()
    expect(loadingDuring).toBe(1)
    expect(store.loadingRanges).toEqual([])
    expect(new Set(seen)).toEqual(new Set(['ready']))
  })

  it('503 on an extra window keeps the data, marks the range, and panning does not retry; retry() does', async () => {
    apiGet.mockRejectedValueOnce(err(503, { code: 'audit_unavailable' }))
    const want = wantDays(30, 14)
    await store.ensureRange(want)
    expect(store.failedRanges).toHaveLength(1)
    expect(store.notice.retry).toBe(true)
    expect(store.byId.has('a')).toBe(true)
    expect(store.status).toBe('ready')
    apiGet.mockClear()
    await store.ensureRange(want)
    expect(apiGet).not.toHaveBeenCalled()
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.retry()
    expect(store.failedRanges).toEqual([])
    expect(apiGet).toHaveBeenCalled()
  })

  it('requests nothing before the earliest session (floor)', async () => {
    apiGet.mockResolvedValue(ok([sess('a', { created_at: nowS() - 20 * DAY, first_seen_at: nowS() - 20 * DAY })]))
    await store.load({})
    apiGet.mockClear()
    await store.ensureRange(wantDays(90, 14))
    for (const c of apiGet.mock.calls) expect(c[1].params.since * 1000).toBeGreaterThanOrEqual(Date.now() - 22 * DAY * 1000)
    expect(apiGet.mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('hard cap: evicts covered slices farthest from the wanted range', async () => {
    const many = (n, base) => Array.from({ length: n }, (_, i) => ({ type: 'processing', start: base + i * 10, end: base + i * 10 + 5 }))
    const recentBase = nowS() - 10 * DAY
    apiGet.mockResolvedValueOnce(ok([sess('a', { stints: many(20000, recentBase) }), sess('b', { stints: many(20000, recentBase) })]))
    await store.load({})
    expect(store.byId.get('a').stints.length).toBeGreaterThan(1000)
    const oldBase = nowS() - 60 * DAY
    apiGet.mockResolvedValue(ok([sess('a', { stints: many(20000, oldBase) }), sess('b', { stints: many(20000, oldBase) })]))
    await store.ensureRange(wantDays(70, 50))
    let total = 0
    for (const e of store.byId.values()) total += e.stints.length
    expect(total).toBeLessThanOrEqual(MAX_LOADED_STINTS)
    // the newest slice of the base is no longer covered
    expect(store.coverage.every((c) => c.to < Date.now() - 2 * DAY * 1000)).toBe(true)
  })
})

describe('portfolioStints store: refresh / reconcile', () => {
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

  it('reconcile does nothing when idle and keeps the base when the refetch fails', async () => {
    await store.reconcile()
    expect(apiGet).not.toHaveBeenCalled()
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    apiGet.mockRejectedValueOnce(err(503, { code: 'audit_unavailable' }))
    await store.reconcile()
    expect(store.byId.has('a')).toBe(true)
    expect(store.status).toBe('ready')
  })

  it('reconcile only invalidates recent time: a window panned to before stays covered', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({})
    await store.ensureRange(wantDays(40, 14))
    apiGet.mockClear()
    await store.ensureRange(wantDays(40, 14))
    expect(apiGet).not.toHaveBeenCalled()
    await store.ensureRange(wantDays(17, 0))
    await store.reconcile()
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(span(apiGet.mock.calls[0])).toBeLessThan(1)
    apiGet.mockClear()
    await store.ensureRange(wantDays(40, 14))
    expect(apiGet).not.toHaveBeenCalled()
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

  it('refresh() is silent: no loading flip, same scope, replaces the window', async () => {
    apiGet.mockResolvedValueOnce({ ...ok([sess('a')]), history_rebuild: rb() })
    await store.load({ projectId: 'p1' })
    const seen = []
    const stop = store.$subscribe(() => seen.push([store.status, store.loadingRanges.length]))
    apiGet.mockResolvedValueOnce({ ...ok([sess('a', { stints: [] }), sess('c')]), history_rebuild: rb({ generation: 5 }) })
    await store.refresh()
    stop()
    expect(seen.map((s) => s[0])).not.toContain('loading')
    expect(seen.every((s) => s[1] === 0)).toBe(true)
    expect(store.status).toBe('ready')
    expect(apiGet.mock.calls[1][1].params.project_id).toBe('p1')
    expect([...store.byId.keys()]).toEqual(['a', 'c'])
    expect(store.baseGeneration).toBe(5)
  })

  it('refresh() refetches only the wanted range; other windows are stale and refetched when panned to', async () => {
    apiGet.mockResolvedValue(ok([sess('a')]))
    await store.load({})
    await store.ensureRange(wantDays(40, 14))
    store.ensureRange(wantDays(17, 0))
    await Promise.resolve()
    apiGet.mockClear()
    await store.refresh()
    expect(apiGet).toHaveBeenCalledTimes(1)
    apiGet.mockClear()
    await store.ensureRange(wantDays(40, 14))
    expect(apiGet).toHaveBeenCalled()
  })

  it('a lazily fetched window of a newer generation does not hide that other windows are older', async () => {
    apiGet.mockResolvedValueOnce({ ...ok([sess('a')]), history_rebuild: rb({ generation: 4 }) })
    await store.load({})
    apiGet.mockResolvedValue({ ...ok([sess('a')]), history_rebuild: rb({ generation: 6 }) })
    await store.ensureRange(wantDays(40, 14))
    expect(store.baseGeneration).toBe(4)
    await store.refresh()
    expect(store.baseGeneration).toBe(6)
  })

  it('refresh() coalesces: one in flight plus one trailing', async () => {
    apiGet.mockResolvedValueOnce(ok([sess('a')]))
    await store.load({})
    let release
    apiGet.mockImplementationOnce(() => new Promise((r) => { release = r }))
    apiGet.mockResolvedValue(ok([sess('a')]))
    const ps = [store.refresh(), store.refresh(), store.refresh()]
    release(ok([sess('a')]))
    await Promise.all(ps)
    expect(apiGet).toHaveBeenCalledTimes(1 + 2)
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

  it('refresh() ignores a response overtaken by a scope change; errors are silent', async () => {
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

  it('refresh() keeps the too-large notice of a partial load and does nothing before ready', async () => {
    await store.refresh()
    expect(apiGet).not.toHaveBeenCalled()
    const cutoff = nowS() - 8.5 * DAY
    apiGet.mockImplementation(async (_u, { params }) => {
      if (params.since < cutoff) throw err(413, { code: 'response_too_large', limit: 'stints' })
      return ok([sess('a')])
    })
    await store.load({})
    expect(store.status).toBe('partial')
    await store.refresh()
    expect(store.status).toBe('partial')
    expect(store.notice.text).toMatch(/Too many stints/)
  })

  it('fetchRebuild() normalizes the light endpoint and returns null on error', async () => {
    apiGet.mockResolvedValueOnce({ history_rebuild: rb() })
    expect(await store.fetchRebuild()).toMatchObject({ state: 'running', done: 3 })
    expect(apiGet).toHaveBeenLastCalledWith('/api/portfolio/history-rebuild')
    apiGet.mockRejectedValueOnce(new Error('x'))
    expect(await store.fetchRebuild()).toBeNull()
  })
})

describe('portfolioStints store: Retry-After (issue #2487)', () => {
  const e503 = (retryAfter) => Object.assign(err(503, { code: 'audit_unavailable' }), { retryAfter })
  afterEach(() => { vi.useRealTimers() })

  it('503 + Retry-After retries once after the delay and clears the hatch', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(e503(2)).mockResolvedValueOnce(ok([sess('a')]))
    const p = store.load({})
    await vi.advanceTimersByTimeAsync(1999)
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.loadingRanges.length).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('ready')
    expect(store.loadingRanges).toEqual([])
    expect(store.notice).toBeNull()
  })
  it('two consecutive 503s: one retry, then the notice with Retry', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(e503(1)).mockRejectedValueOnce(e503(1))
    const p = store.load({})
    await vi.advanceTimersByTimeAsync(5000)
    await p
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('unavailable')
    expect(store.notice.retry).toBe(true)
  })
  it('503 without Retry-After: no automatic retry', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(e503(null))
    await store.load({})
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('unavailable')
  })
  it('a scope change during the wait cancels the timer', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(e503(5)).mockResolvedValue(ok([sess('b')]))
    const p = store.load({ projectId: 'p1' })
    await vi.advanceTimersByTimeAsync(1000)
    const q = store.load({ projectId: 'p2' })
    await vi.advanceTimersByTimeAsync(10000)
    await Promise.all([p, q])
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(apiGet.mock.calls.every((c, i) => i === 0 ? c[1].params.project_id === 'p1' : c[1].params.project_id === 'p2')).toBe(true)
  })
  it('retry() during the wait does not double-fetch', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(e503(2)).mockResolvedValue(ok([sess('a')]))
    const p = store.load({})
    await vi.advanceTimersByTimeAsync(500)
    const r = store.retry()
    await vi.advanceTimersByTimeAsync(3000)
    await Promise.all([p, r])
    expect(apiGet).toHaveBeenCalledTimes(2)
  })
  it('413 still bisects (unchanged)', async () => {
    apiGet.mockRejectedValueOnce(err(413, { code: 'too_many_stints' })).mockResolvedValue(ok([]))
    await store.load({})
    expect(apiGet.mock.calls.length).toBeGreaterThanOrEqual(3)
  })
})
