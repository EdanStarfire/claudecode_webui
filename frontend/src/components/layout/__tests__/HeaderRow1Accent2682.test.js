import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen } from '@testing-library/vue'
import { nextTick } from 'vue'
import { renderWithStores } from '@/test-utils/render'
import HeaderRow1 from '@/components/layout/HeaderRow1.vue'

vi.mock('@/utils/api', () => ({ api: { get: vi.fn(), post: vi.fn().mockResolvedValue({}), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }, getAuthToken: vi.fn() }))
beforeEach(() => setActivePinia(createPinia()))

const sess = (id, state, is_processing = false, extra = {}) => [id, { session_id: id, state, is_processing, ...extra }]

async function setup(sessions) {
  const r = renderWithStores(HeaderRow1)
  const { usePollingStore } = await import('@/stores/polling')
  const { useSessionStore } = await import('@/stores/session')
  const { useUIStore } = await import('@/stores/ui')
  const poll = usePollingStore(r.pinia); const store = useSessionStore(r.pinia); const ui = useUIStore(r.pinia)
  store.sessions = new Map(sessions)
  poll.uiState = 'connected'; ui.setAppDataStatus('loaded')
  await nextTick()
  return { ...r, poll, store, ui, bar: () => screen.getByTestId('header-accent') }
}

describe('top bar state accent (issue #2682)', () => {
  it('shows present states in the fixed order, never counts', async () => {
    const { bar } = await setup([sess('a', 'error'), sess('b', 'active', true), sess('c', 'active', true), sess('d', 'paused')])
    expect(bar().dataset.accent).toBe('working waiting error')
    expect(screen.getByTestId('header-accent-live').textContent).toBe('Fleet states present: Working, Waiting on you, Error')
  })
  it('is gray (none) for idle, off and ephemeral sessions', async () => {
    const { bar } = await setup([sess('a', 'active'), sess('b', 'terminated'), sess('c', 'error', false, { is_ephemeral: true })])
    expect(bar().dataset.accent).toBe('none')
    expect(bar().style.getPropertyValue('--hdr-accent-line')).toContain('--pf-st-stopped')
  })
  it('has no accent before the first load or while the backend is unreachable', async () => {
    const { bar, ui, poll } = await setup([sess('a', 'active', true)])
    expect(bar().dataset.accent).toBe('working')
    poll.uiState = 'connecting'; await nextTick()
    expect(bar().dataset.accent).toBeUndefined()
    poll.uiState = 'connected'; ui.setAppDataStatus('loading'); await nextTick()
    expect(bar().dataset.accent).toBeUndefined()
    expect(screen.getByTestId('header-accent-live').textContent).toBe('')
  })
  it('updates live and keeps the connection indicator unchanged', async () => {
    const { bar, store } = await setup([sess('a', 'active', true)])
    store.sessions = new Map([sess('a', 'paused')]); await nextTick()
    expect(bar().dataset.accent).toBe('waiting')
    expect(screen.getByTestId('connection-indicator').classList.contains('connected')).toBe(true)
  })
})
