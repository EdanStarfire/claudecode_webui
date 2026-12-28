import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { usePortfolioSearchStore } from '../portfolioSearch'
import { apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))

const idx = (id = 'h1') => ({ history_id: id, turns: [['b:10', 'm1', 1], ['b:50', 'm2', 1]] })
let store
beforeEach(() => { setActivePinia(createPinia()); store = usePortfolioSearchStore(); apiGet.mockReset() })
afterEach(() => { vi.useRealTimers() })

// Issue #2618: the history index cache of the panel search.
describe('portfolioSearch store', () => {
  it('loads once per key and maps offsets to turns', async () => {
    apiGet.mockResolvedValue(idx())
    const [a, b] = await Promise.all([store.ensure('k', '/u'), store.ensure('k', '/u')])
    expect(a).toBe(b)
    await store.ensure('k', '/u')
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.turnOf('k', 49)).toBe(1)
    expect(store.turnOf('k', 50)).toBe(2)
    expect(store.turnOf('k', 3)).toBe(0)
    expect(store.turnOf('other', 3)).toBe(null)
  })
  it('refetches for another history id or an old index', async () => {
    apiGet.mockResolvedValueOnce(idx('h1')).mockResolvedValueOnce(idx('h2'))
    await store.ensure('k', '/u')
    expect((await store.ensure('k', '/u', { historyId: 'h2' })).historyId).toBe('h2')
    apiGet.mockResolvedValueOnce(idx('h2'))
    await store.ensure('k', '/u', { maxAgeMs: -1 })
    expect(apiGet).toHaveBeenCalledTimes(3)
  })
  it('retries a 503 index_building and records a failure as an error entry', async () => {
    vi.useFakeTimers()
    apiGet.mockRejectedValueOnce(Object.assign(new Error('b'), { status: 503 })).mockResolvedValueOnce(idx())
    const p = store.ensure('k', '/u')
    await vi.advanceTimersByTimeAsync(5000)
    expect((await p).status).toBe('ready')
    apiGet.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))
    expect((await store.ensure('e', '/u')).status).toBe('error')
    expect(store.turnOf('e', 5)).toBe(null)
  })
  it('clear drops entries', async () => {
    apiGet.mockResolvedValue(idx())
    await store.ensure('k', '/u')
    store.clear()
    expect(store.entryOf('k')).toBe(null)
  })
})
