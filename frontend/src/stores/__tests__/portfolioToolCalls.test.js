import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { usePortfolioToolCallsStore, CONCURRENCY, MAX_ENTRIES, MAX_BYTES, estimateBytes } from '../portfolioToolCalls'
import { apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))

const deferred = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b }); return { p, resolve, reject } }
const detail = (n = 1, extra = {}) => ({ tool_use_id: `t${n}`, name: 'Bash', status: 'completed', input: { command: 'ls' }, result: { blocks: [{ type: 'text', text: 'x' }] }, ...extra })
const err = (status, detail, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { status, data: { detail }, ...extra })
let store
beforeEach(() => { setActivePinia(createPinia()); store = usePortfolioToolCallsStore(); apiGet.mockReset() })
afterEach(() => { vi.useRealTimers() })
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('portfolioToolCalls store', () => {
  it('fetches once per key and revision, then serves the entry', async () => {
    apiGet.mockResolvedValue(detail())
    store.request('k1', '/u/1', 'completed|1')
    expect(store.entryOf('k1').status).toBe('loading')
    await flush()
    expect(store.entryOf('k1')).toMatchObject({ status: 'ready', data: detail() })
    store.request('k1', '/u/1', 'completed|1')
    expect(apiGet).toHaveBeenCalledTimes(1)
  })
  it('fetches again when the revision changed and keeps the old data meanwhile', async () => {
    apiGet.mockResolvedValueOnce(detail(1, { status: 'running', result: null }))
    store.request('k', '/u', 'running|')
    await flush()
    const d = deferred()
    apiGet.mockReturnValueOnce(d.p)
    store.request('k', '/u', 'completed|9')
    expect(store.entryOf('k')).toMatchObject({ status: 'loading', data: { status: 'running' } })
    d.resolve(detail())
    await flush()
    expect(store.entryOf('k').data.status).toBe('completed')
  })
  it('runs at most 3 requests at a time and starts queued ones as slots free', async () => {
    const ds = Array.from({ length: 5 }, deferred)
    ds.forEach((d) => apiGet.mockReturnValueOnce(d.p))
    for (let i = 0; i < 5; i++) store.request(`k${i}`, `/u/${i}`, 'r')
    expect(CONCURRENCY).toBe(3)
    expect(apiGet).toHaveBeenCalledTimes(3)
    ds[0].resolve(detail(0)); await flush()
    expect(apiGet).toHaveBeenCalledTimes(4)
    ds[1].resolve(detail(1)); ds[2].resolve(detail(2)); ds[3].resolve(detail(3)); ds[4].resolve(detail(4)); await flush(); await flush()
    expect([0, 1, 2, 3, 4].every((i) => store.entryOf(`k${i}`).status === 'ready')).toBe(true)
  })
  it('evicts the least recently used entry beyond 20 entries and keeps a touched one', async () => {
    apiGet.mockImplementation(async () => detail())
    for (let i = 0; i < MAX_ENTRIES; i++) { store.request(`k${i}`, `/u/${i}`, 'r'); await flush() }
    store.request('k0', '/u/0', 'r') // touch: now most recent
    store.request('new', '/u/new', 'r'); await flush()
    expect(store.entryOf('k0')).not.toBe(null)
    expect(store.entryOf('k1')).toBe(null)
    expect(store.entries.size).toBe(MAX_ENTRIES)
  })
  it('evicts by size (2 MiB)', async () => {
    const big = () => detail(1, { result: { blocks: [{ type: 'text', text: 'a'.repeat(900 * 1024) }] } })
    apiGet.mockImplementation(async () => big())
    for (let i = 0; i < 3; i++) { store.request(`b${i}`, `/u/${i}`, 'r'); await flush() }
    expect(estimateBytes(big())).toBeGreaterThan(MAX_BYTES / 3)
    expect(store.entryOf('b0')).toBe(null)
    expect(store.entryOf('b2')).not.toBe(null)
  })
  it('retries a 503 using Retry-After, then succeeds', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(err(503, 'turns_busy', { retryAfter: 2 })).mockResolvedValueOnce(detail())
    store.request('k', '/u', 'r')
    await vi.advanceTimersByTimeAsync(0)
    expect(apiGet).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1900)
    expect(apiGet).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(store.entryOf('k').status).toBe('ready')
  })
  it('gives up after three 503s with an error entry that carries retryAfter, Retry starts over', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValue(err(503, 'index_building', { retryAfter: 1 }))
    store.request('k', '/u', 'r')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(apiGet).toHaveBeenCalledTimes(3)
    expect(store.entryOf('k')).toMatchObject({ status: 'error', retryAfter: 1 })
    apiGet.mockReset(); apiGet.mockResolvedValue(detail())
    store.retry('k', '/u')
    await vi.advanceTimersByTimeAsync(0)
    expect(store.entryOf('k').status).toBe('ready')
  })
  it('404 with a call code is not_found, other errors are errors (no retry)', async () => {
    apiGet.mockRejectedValueOnce(err(404, { code: 'tool_call_not_found' }))
    store.request('a', '/u/a', 'r'); await flush()
    expect(store.entryOf('a').status).toBe('not_found')
    apiGet.mockRejectedValueOnce(err(500, 'boom'))
    store.request('b', '/u/b', 'r'); await flush()
    expect(store.entryOf('b').status).toBe('error')
    expect(apiGet).toHaveBeenCalledTimes(2)
  })
  it('clear aborts in-flight requests, drops queued ones and every entry', async () => {
    const signals = []
    apiGet.mockImplementation((u, { signal }) => { signals.push(signal); return new Promise(() => {}) })
    for (let i = 0; i < 5; i++) store.request(`k${i}`, `/u/${i}`, 'r')
    store.clear()
    expect(signals).toHaveLength(3)
    expect(signals.every((s) => s.aborted)).toBe(true)
    expect(store.entries.size).toBe(0)
    await flush()
    expect(apiGet).toHaveBeenCalledTimes(3)
  })
})
