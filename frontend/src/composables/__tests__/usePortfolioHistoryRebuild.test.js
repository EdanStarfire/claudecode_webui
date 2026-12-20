import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn() }))
import { apiGet } from '@/utils/api'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { usePortfolioHistoryRebuild, POLL_MS } from '../usePortfolioHistoryRebuild'

const rb = (o = {}) => ({ state: 'running', sessions_total: 10, sessions_done: 2, sessions_unrebuildable: 0, generation: 1, ...o })
const stintsRes = (history_rebuild) => ({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [], history_rebuild })
const calls = (url) => apiGet.mock.calls.filter((c) => c[0] === url).length

let store, wrapper
async function setup(initial) {
  apiGet.mockResolvedValueOnce(stintsRes(initial))
  await store.load({})
  wrapper = mount(defineComponent({ setup() { usePortfolioHistoryRebuild(store) }, template: '<div />' }))
  await flushPromises()
}
function setVisibility(v) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  store = usePortfolioStintsStore()
  vi.clearAllMocks()
  setVisibility('visible')
})
afterEach(() => { wrapper?.unmount(); vi.useRealTimers() })

describe('usePortfolioHistoryRebuild', () => {
  it('does not poll while idle (old backend or finished)', async () => {
    await setup(undefined)
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(calls('/api/portfolio/history-rebuild')).toBe(0)
  })

  it('polls every 5 s while running; an unchanged generation does not refresh', async () => {
    await setup(rb())
    apiGet.mockResolvedValue({ history_rebuild: rb({ sessions_done: 3 }) })
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(calls('/api/portfolio/history-rebuild')).toBe(2)
    expect(calls('/api/portfolio/stints')).toBe(1)
    expect(store.historyRebuild.done).toBe(3)
  })

  it('a changed generation triggers exactly one silent refresh', async () => {
    await setup(rb())
    apiGet.mockImplementation(async (url) => (url === '/api/portfolio/history-rebuild'
      ? { history_rebuild: rb({ generation: 2, sessions_done: 4 }) }
      : stintsRes(rb({ generation: 2, sessions_done: 4 }))))
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(calls('/api/portfolio/stints')).toBe(2) // initial load + one refresh
    expect(store.status).toBe('ready')
  })

  it('running -> idle does one final refresh, clears the indicator state and stops polling', async () => {
    await setup(rb())
    apiGet.mockImplementation(async (url) => (url === '/api/portfolio/history-rebuild'
      ? { history_rebuild: { state: 'idle', sessions_total: 10, sessions_done: 10, generation: 1 } }
      : stintsRes({ state: 'idle', generation: 1 })))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(store.historyRebuild.state).toBe('idle')
    expect(calls('/api/portfolio/stints')).toBe(2)
    const n = calls('/api/portfolio/history-rebuild')
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(calls('/api/portfolio/history-rebuild')).toBe(n)
  })

  it('poll errors are swallowed and polling continues', async () => {
    await setup(rb())
    apiGet.mockRejectedValue(new Error('down'))
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(store.historyRebuild.state).toBe('running')
    expect(calls('/api/portfolio/history-rebuild')).toBe(2)
  })

  it('pauses while hidden, resumes with an immediate poll when visible, and stops on unmount', async () => {
    await setup(rb())
    apiGet.mockResolvedValue({ history_rebuild: rb() })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(calls('/api/portfolio/history-rebuild')).toBe(0)
    setVisibility('visible')
    await flushPromises()
    expect(calls('/api/portfolio/history-rebuild')).toBe(1)
    wrapper.unmount(); wrapper = null
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(calls('/api/portfolio/history-rebuild')).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
