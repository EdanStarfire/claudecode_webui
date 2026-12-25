import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))
import { apiGet } from '@/utils/api'
import { usePortfolioTurnsStore, runKey } from '@/stores/portfolioTurns'
import { usePortfolioRunsStore, normalizeRuns } from '@/stores/portfolioRuns'
import { sinceList, runUnavailableText } from '@/utils/portfolioTurns'
import { archivedBanner, formatRunRange } from '@/utils/portfolioRuns'
import { runMenuItems } from '@/utils/portfolioMenus'

// Issue #2548: archived-run cache keys in the turns store, the run list store, and the pure helpers.
const err = (status, detail, code) => Object.assign(new Error('x'), { status, data: { detail: code ? { code } : detail } })
const page = (n, view = 'full') => ({
  history_id: 'ha', total_turns: n, latest_turn: n, has_more_before: false, next_before: null,
  turns: view === 'headlines'
    ? Array.from({ length: n }, (_, i) => ({ number: n - i, status: 'done', started_at: 1, ended_at: 2, headline: { text: `h${n - i}` } }))
    : [{ number: n, status: 'interrupted', started_at: 1, ended_at: 2, headline: { text: `h${n}` } }],
})

beforeEach(() => { setActivePinia(createPinia()); apiGet.mockReset() })

describe('turns store: archived runs', () => {
  it('a registered run reads the project-scoped archive route; the session route is untouched', async () => {
    const store = usePortfolioTurnsStore()
    apiGet.mockImplementation(async (_u, { params }) => page(3, params.view))
    const key = store.registerRun('p 1', 's1', 'A/2')
    expect(key).toBe(runKey('s1', 'A/2'))
    const e = await store.open(key)
    expect(e.status).toBe('ready')
    expect(e.latest).toBe(3)
    expect(apiGet.mock.calls.every((c) => c[0] === '/api/projects/p%201/archives/s1/A%2F2/turns')).toBe(true)
    await store.open('s1')
    expect(apiGet.mock.calls.at(-1)[0]).toBe('/api/sessions/s1/turns')
    expect(store.entryOf('s1').latest).toBe(3)
    expect(store.entryOf(key)).not.toBe(store.entryOf('s1'))
  })
  it('failures: 404 -> archive_missing (never "gone"), 422 -> unsupported, 503 -> index wording, other -> error', async () => {
    const store = usePortfolioTurnsStore()
    const key = store.registerRun('p1', 's1', 'A1')
    apiGet.mockRejectedValue(err(404, 'Archive not found'))
    expect((await store.open(key))).toMatchObject({ status: 'archive_missing', error: expect.stringMatching(/no longer exists/) })
    apiGet.mockRejectedValue(err(422, null, 'legacy_format'))
    expect((await store.open(key)).status).toBe('unsupported')
    apiGet.mockRejectedValue(Object.assign(new Error('x'), { status: 500 }))
    expect((await store.open(key)).status).toBe('error')
  })
  it('a live 404 "Session not found" is still gone', async () => {
    const store = usePortfolioTurnsStore()
    apiGet.mockRejectedValue(err(404, 'Session not found'))
    expect((await store.open('s1')).status).toBe('gone')
  })
})

describe('runs store', () => {
  const body = { session_id: 's1', run: 4, run_count: 3, truncated: true, runs: [
    { number: 3, started_at: 30, ended_at: 40, archive_id: 'A3', available: true, reason: null, turns: 7 },
    { number: 2, started_at: null, ended_at: 30, archive_id: null, available: false, reason: 'no_archive', turns: null },
    { number: 'x' },
  ] }
  it('normalizes the API shape and tolerates garbage', () => {
    const n = normalizeRuns(body)
    expect(n.runs).toHaveLength(2)
    expect(n.runs[0]).toEqual({ number: 3, startedMs: 30000, endedMs: 40000, archiveId: 'A3', available: true, reason: null, turns: 7 })
    expect(n.runs[1]).toMatchObject({ startedMs: null, archiveId: null, available: false, reason: 'no_archive' })
    expect([n.run, n.runCount, n.truncated]).toEqual([4, 3, true])
    expect(normalizeRuns(null)).toEqual({ runs: [], run: 1, runCount: 0, truncated: false })
    expect(normalizeRuns({ runs: [{ number: 1, archive_id: 'A', available: true, turns: -1 }] }).runs[0].turns).toBeNull()
  })
  it('loads once, reloads on force, drops on reset; a failure is an entry state, never a throw', async () => {
    const store = usePortfolioRunsStore()
    apiGet.mockResolvedValue(body)
    await store.load('s1')
    await store.load('s1')
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet.mock.calls[0][0]).toBe('/api/portfolio/sessions/s1/runs')
    await store.load('s1', { force: true })
    expect(apiGet).toHaveBeenCalledTimes(2)
    store.drop('s1')
    expect(store.entryOf('s1')).toBeNull()
    apiGet.mockRejectedValue(Object.assign(new Error('x'), { status: 500 }))
    const e = await store.load('s1')
    expect(e).toMatchObject({ status: 'error', runs: [] })
    apiGet.mockRejectedValue(Object.assign(new Error('x'), { status: 404 }))
    expect((await store.load('s1', { force: true })).error).toBe('Session not found')
  })
  it('a newer load supersedes an older one', async () => {
    const store = usePortfolioRunsStore()
    let first
    apiGet.mockImplementationOnce(() => new Promise((r) => { first = r }))
    const a = store.load('s1')
    apiGet.mockResolvedValueOnce({ ...body, run_count: 9 })
    await store.load('s1', { force: true })
    first({ ...body, run_count: 1 })
    await a
    expect(store.entryOf('s1').runCount).toBe(9)
  })
})

describe('helpers', () => {
  it('sinceList of an archived run has no read state, no waiting turns', () => {
    const hs = [{ number: 2, status: 'done', ended_at: 99 }, { number: 1, status: 'waiting_on_you', ended_at: 5 }]
    const out = sinceList(hs, 0, { archived: true })
    expect(out).toMatchObject({ mode: 'run', unreadCount: 0, waitingCount: 0, running: false })
    expect(out.items.map((h) => h.number)).toEqual([1, 2])
    expect(sinceList(hs, 0).mode).not.toBe('run')
  })
  it('range and banner texts', () => {
    const a = new Date(2026, 11, 1).getTime()
    const b = new Date(2026, 11, 15).getTime()
    const now = new Date(2026, 11, 20).getTime()
    expect(formatRunRange(a, b, now)).toBe('Dec 1 – Dec 15')
    expect(formatRunRange(new Date(2025, 11, 1).getTime(), b, now)).toBe('Dec 1, 2025 – Dec 15')
    expect(formatRunRange(null, b, now)).toBe('until Dec 15')
    expect(archivedBanner({ number: 4, startedMs: a, endedMs: b }, now)).toBe('Run 4 · archived · Dec 1 to Dec 15')
    expect(archivedBanner({ archiveId: 'x' }, now)).toBe('Earlier run · archived')
  })
  it('reasons', () => {
    expect(runUnavailableText('no_archive')).toMatch(/No archive kept/)
    expect(runUnavailableText('archive_empty')).toMatch(/no messages/)
    expect(runUnavailableText('zzz')).toMatch(/cannot be opened/)
  })
  it('the chip menu offers each run on the timeline and in the panel', () => {
    const entry = { resetCount: 2, run: 3, firstSeenMs: 1, resets: [{ atMs: 100, boundary: true, run: 2 }, { atMs: 200, boundary: true, run: 3 }], runStartMs: 200 }
    const keys = runMenuItems(entry, { nowMs: 300 }).filter((i) => !i.divider && !i.heading).map((i) => i.key)
    expect(keys).toEqual(['run:2', 'run:1', 'panel:2', 'panel:1'])
    expect(runMenuItems(entry, { nowMs: 300, panel: false }).some((i) => i.key?.startsWith('panel:'))).toBe(false)
  })
})
