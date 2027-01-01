import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { defineComponent, h, reactive, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { makeSession } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))
vi.mock('@/stores/polling', () => ({ usePollingStore: vi.fn(() => ({ connectSession: vi.fn(), disconnectSession: vi.fn() })) }))
const route = reactive({ name: 'portfolio', params: {} })
vi.mock('vue-router', () => ({ useRoute: () => route, useRouter: () => ({ push: vi.fn() }) }))

import { useViewedReporting } from '../useViewedReporting'
import { useSessionStore } from '@/stores/session'

const iso = (ago) => new Date(Date.now() - ago).toISOString()
const viewedCalls = () => apiMock.post.mock.calls.filter(([u]) => u.endsWith('/viewed')).map(([u]) => u)

let mounted = null
function setup() {
  const store = useSessionStore()
  store.sessions.set('A', makeSession({ session_id: 'A', last_completion_at: iso(5000), read_through_at: null, finished_turn_count: 1, read_up_to: 0 }))
  store.sessions.set('B', makeSession({ session_id: 'B', last_completion_at: iso(5000), read_through_at: null, finished_turn_count: 1, read_up_to: 0 }))
  const wrapper = mounted = mount(defineComponent({ setup() { useViewedReporting(); return () => h('div') } }))
  return { store, wrapper }
}
const show = async (store, id) => {
  store.currentSessionId = id
  route.name = 'session'
  route.params = { sessionId: id }
  await nextTick()
}

describe('useViewedReporting (#2472)', () => {
  afterEach(() => { mounted?.unmount(); mounted = null })

  beforeEach(() => {
    setActivePinia(createPinia())
    apiMock.post.mockReset().mockResolvedValue({ success: true })
    route.name = 'portfolio'
    route.params = {}
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  })

  it('does nothing while no session is displayed (Portfolio, current session set)', async () => {
    const { store } = setup()
    store.currentSessionId = 'A'
    await nextTick()
    expect(viewedCalls()).toEqual([])
  })

  it('(a) reports a session when it becomes displayed', async () => {
    const { store } = setup()
    await show(store, 'A')
    expect(viewedCalls()).toEqual(['/api/sessions/A/viewed'])
  })

  it('session switching A->B reports B only; A is not re-marked', async () => {
    const { store } = setup()
    await show(store, 'A')
    apiMock.post.mockClear()
    await show(store, 'B')
    expect(viewedCalls()).toEqual(['/api/sessions/B/viewed'])
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/B/viewed', { turn: 1 })
  })

  it('(c) a finished turn on the displayed session is reported with its count; stays read', async () => {
    const { store } = setup()
    await show(store, 'A')
    store.sessions.set('A', makeSession({ session_id: 'A', finished_turn_count: 1, read_up_to: 1 }))
    await nextTick()
    apiMock.post.mockClear()
    store.sessions.set('A', makeSession({ session_id: 'A', finished_turn_count: 2, read_up_to: 1 }))
    await nextTick()
    expect(viewedCalls()).toEqual(['/api/sessions/A/viewed'])
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/A/viewed', { turn: 2 })
  })

  it('Mark unread while displayed is not undone by further store updates (no timer, no re-mark)', async () => {
    const { store } = setup()
    await show(store, 'A')
    apiMock.post.mockClear()
    store.sessions.set('A', makeSession({ session_id: 'A', finished_turn_count: 1, read_up_to: 0 }))
    await nextTick()
    expect(viewedCalls()).toEqual([])
  })

  it('hidden tab never reports; becoming visible does (b)', async () => {
    const { store } = setup()
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await show(store, 'A')
    expect(viewedCalls()).toEqual([])
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(viewedCalls()).toEqual(['/api/sessions/A/viewed'])
  })
})
