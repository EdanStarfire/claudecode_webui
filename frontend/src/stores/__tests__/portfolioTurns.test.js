import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', () => ({ apiGet: (...a) => apiGet(...a) }))
import { usePortfolioTurnsStore, MAX_ENTRIES } from '../portfolioTurns'
import { turnNotes } from '@/utils/portfolioTurns'

const turn = (n, extra = {}) => ({ number: n, message_id: `m${n}`, status: 'done', started_at: n, ended_at: n + 1, headline: { text: `t${n}` }, ...extra })
const page = (turns, extra = {}) => ({ history_id: 'h1', total_turns: 10, latest_turn: 10, has_more_before: false, next_before: null, turns, ...extra })
function serve({ latest = 10 } = {}) {
  apiGet.mockImplementation(async (url, { params }) => {
    if (params.view === 'headlines') {
      const before = params.before ?? latest + 1
      const nums = []
      for (let n = before - 1; n >= Math.max(1, before - params.limit); n--) nums.push(n)
      const low = nums[nums.length - 1] ?? 1
      return page(nums.map((n) => turn(n)), { latest_turn: latest, has_more_before: low > 1, next_before: low > 1 ? low : null })
    }
    const before = params.before ?? latest + 1
    return page([turn(before - 1)], { latest_turn: latest })
  })
}
const err = (status, code) => Object.assign(new Error('x'), { status, data: { detail: { code } } })

let store
beforeEach(() => { setActivePinia(createPinia()); store = usePortfolioTurnsStore(); apiGet.mockReset() })
afterEach(() => vi.useRealTimers())

describe('portfolioTurns store', () => {
  it('open fetches latest full + headlines page in parallel', async () => {
    serve()
    const e = await store.open('s1')
    expect(e.status).toBe('ready')
    expect(e.latest).toBe(10)
    expect(e.turns.get(10).number).toBe(10)
    expect(e.headlines.size).toBe(20 > 10 ? 10 : 20)
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(apiGet.mock.calls.map((c) => c[1].params.view).sort()).toEqual(['full', 'headlines'])
  })
  it('steps with before=k+1 limit=1 and caches finished turns', async () => {
    serve(); await store.open('s1'); apiGet.mockClear()
    const t = await store.loadTurn('s1', 4)
    expect(t.number).toBe(4)
    expect(apiGet.mock.calls[0][1].params).toMatchObject({ before: 5, limit: 1, view: 'full' })
    await store.loadTurn('s1', 4)
    expect(apiGet).toHaveBeenCalledTimes(1)
  })
  it('refetches a running turn', async () => {
    serve(); await store.open('s1')
    store.entries.get('s1').turns.set(10, turn(10, { status: 'running' }))
    apiGet.mockClear()
    await store.loadTurn('s1', 10)
    expect(apiGet).toHaveBeenCalledTimes(1)
  })
  it('older headlines page uses next_before', async () => {
    serve(); await store.open('s1')
    expect(store.entryOf('s1').hasMoreBefore).toBe(false)
    serve({ latest: 50 }); await store.open('s2')
    expect(store.entryOf('s2').hasMoreBefore).toBe(true)
    await store.loadOlderHeadlines('s2')
    expect(apiGet.mock.calls.at(-1)[1].params).toMatchObject({ view: 'headlines', before: 31 })
    expect(store.entryOf('s2').headlines.size).toBe(40)
  })
  it('LRU evicts the least recently used', async () => {
    serve()
    for (let i = 0; i < MAX_ENTRIES + 1; i++) await store.open(`s${i}`)
    expect(store.entryOf('s0')).toBe(null)
    expect(store.entryOf(`s${MAX_ENTRIES}`)).not.toBe(null)
  })
  it('history_id change resets the entry', async () => {
    serve(); await store.open('s1')
    apiGet.mockImplementation(async (u, { params }) => page([turn(3)], { history_id: 'h2', latest_turn: 3, total_turns: 3 }))
    const r = await store.refresh('s1')
    expect(r.entry.historyId).toBe('h2')
    expect(r.entry.latest).toBe(3)
    expect([...r.entry.turns.keys()]).toEqual([3])
  })
  it('refresh reports a new latest turn without touching older cache', async () => {
    serve(); await store.open('s1'); await store.loadTurn('s1', 4)
    serve({ latest: 11 })
    const r = await store.refresh('s1')
    expect(r.newLatest).toBe(11)
    expect(r.entry.turns.has(4)).toBe(true)
  })
  it('issue #2531: refresh invalidates a cached non-final full turn the headlines now report as continued', async () => {
    const running = (n) => turn(n, { status: 'running', ended_at: null })
    apiGet.mockImplementation(async (u, { params }) => params.view === 'headlines'
      ? page([running(10), turn(9)], { latest_turn: 10 })
      : page([running(10)], { latest_turn: 10 }))
    await store.open('s1')
    expect(store.entryOf('s1').turns.get(10).status).toBe('running')
    apiGet.mockImplementation(async (u, { params }) => params.view === 'headlines'
      ? page([turn(11, { status: 'running' }), turn(10, { status: 'continued', continued_in: 11 }), turn(9)], { latest_turn: 11 })
      : page([turn(11, { status: 'running', unprompted_segments: 1 })], { latest_turn: 11 }))
    const r = await store.refresh('s1')
    expect(r.newLatest).toBe(11)
    const e = r.entry
    // the stale full turn must not shadow the fresh headline: notes of 11 equal those of a fresh open
    const lookup = (n) => e.turns.get(n) ?? e.headlines.get(n) ?? null
    expect(lookup(10)).toMatchObject({ status: 'continued', continued_in: 11 })
    const live = turnNotes(e.turns.get(11), lookup(10), lookup)
    setActivePinia(createPinia())
    const fresh = usePortfolioTurnsStore()
    await fresh.open('s1')
    const f = fresh.entryOf('s1')
    const flookup = (n) => f.turns.get(n) ?? f.headlines.get(n) ?? null
    expect(live).toEqual(turnNotes(f.turns.get(11), flookup(10), flookup))
    expect(live.map((n) => n.key)).toEqual(['from', 'follow'])
  })
  it('retries 503 index_building then succeeds', async () => {
    vi.useFakeTimers()
    let n = 0
    apiGet.mockImplementation(async (u, { params }) => {
      if (n++ < 2) throw err(503, 'index_building')
      return page([turn(1)], { latest_turn: 1, total_turns: 1 })
    })
    const p = store.open('s1')
    await vi.advanceTimersByTimeAsync(20000)
    expect((await p).status).toBe('ready')
  })
  describe('Retry-After (issue #2487)', () => {
    const withRa = (ra) => Object.assign(err(503, 'index_building'), { retryAfter: ra })
    const setup = (e) => {
      let n = 0
      apiGet.mockImplementation(async () => {
        n++
        if (n <= 2) throw e // open() requests two pages in parallel
        return page([turn(1)], { latest_turn: 1, total_turns: 1 })
      })
      return () => n
    }
    it('waits the server value, not the fixed backoff', async () => {
      vi.useFakeTimers()
      const calls = setup(withRa(3))
      const p = store.open('s1')
      await vi.advanceTimersByTimeAsync(2999)
      expect(calls()).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect((await p).status).toBe('ready')
    })
    it('falls back to 2000 ms x attempt without it', async () => {
      vi.useFakeTimers()
      const calls = setup(err(503, 'index_building'))
      const p = store.open('s1')
      await vi.advanceTimersByTimeAsync(1999)
      expect(calls()).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect((await p).status).toBe('ready')
    })
    it('clamps a long value to 30 s', async () => {
      vi.useFakeTimers()
      const calls = setup(withRa(60))
      const p = store.open('s1')
      await vi.advanceTimersByTimeAsync(29999)
      expect(calls()).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect((await p).status).toBe('ready')
    })
    it('stops when aborted during the wait', async () => {
      vi.useFakeTimers()
      const calls = setup(withRa(3))
      const p = store.open('s1')
      await vi.advanceTimersByTimeAsync(1000)
      const q = store.open('s1') // supersedes (aborts) the first
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all([p, q])
      expect(calls()).toBe(4) // 2 failed first-attempt calls + the superseding open's 2 (the aborted retry never fires)
    })
  })
  it('maps 404, legacy_format, and other errors; keeps going after abort supersede', async () => {
    apiGet.mockRejectedValue(Object.assign(new Error('x'), { status: 404, data: { detail: 'Session not found' } })); expect((await store.open('a')).status).toBe('gone')
    apiGet.mockRejectedValue(err(422, 'legacy_format')); expect((await store.open('b')).status).toBe('unsupported')
    apiGet.mockRejectedValue(err(500)); expect((await store.open('c')).status).toBe('error')
  })
  it('a route 404 (old Backend, detail "Not Found") is an error with a message, not gone', async () => {
    apiGet.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404, data: { detail: 'Not Found' } }))
    const e = await store.open('a')
    expect(e.status).toBe('error')
    expect(e.error).toBe('Not Found')
  })
  it('a newer open supersedes an older one', async () => {
    let release
    apiGet.mockImplementationOnce(() => new Promise((r) => { release = r }))
    apiGet.mockImplementationOnce(async () => page([turn(1)], { latest_turn: 1, total_turns: 1 }))
    const first = store.open('s1')
    serve({ latest: 2 })
    const second = await store.open('s1')
    release(page([turn(1)], { latest_turn: 1 }))
    await first
    expect(second.latest).toBe(2)
    expect(store.entryOf('s1').latest).toBe(2)
  })
  it('drop removes the entry', async () => {
    serve(); await store.open('s1'); store.drop('s1')
    expect(store.entryOf('s1')).toBe(null)
  })
})
