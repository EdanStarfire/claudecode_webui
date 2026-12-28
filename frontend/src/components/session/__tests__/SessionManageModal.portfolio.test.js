import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import SessionManageModal from '@/components/session/SessionManageModal.vue'
import { makeSession } from '@/test-utils/factories'

// Issue #2471: End Session (and the other navigating actions) in the Manage modal must not leave
// the Portfolio when the modal was opened from it; the session-page behaviour stays unchanged.
const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('bootstrap/js/dist/modal', () => ({
  default: class ModalStub { show() {} hide() {} dispose() {} }
}))

const flush = () => new Promise(r => setTimeout(r, 0))
const noop = { template: '<div />' }
const routes = [
  { path: '/', component: noop },
  { path: '/overview', name: 'home', component: noop },
  { path: '/portfolio', name: 'portfolio', component: noop },
  { path: '/session/:sessionId', name: 'session', component: noop },
  { path: '/project/:projectId', component: noop },
]

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.get.mockResolvedValue({ has_history: false, has_archives: false })
  apiMock.post.mockResolvedValue({})
})

async function setup({ initialRoute, data = {}, current = true, sessionOverrides = {} }) {
  const { pinia, router } = renderWithStores(SessionManageModal, { routes, initialRoute })
  await router.push(initialRoute)
  await flush()
  const { useSessionStore } = await import('@/stores/session')
  const { useUIStore } = await import('@/stores/ui')
  const { usePollingStore } = await import('@/stores/polling')
  const sessionStore = useSessionStore(pinia)
  const uiStore = useUIStore(pinia)
  const pollingStore = usePollingStore(pinia)
  const session = makeSession({ session_id: 'sess-1', project_id: 'proj-1', name: 'Alpha', ...sessionOverrides })
  sessionStore.sessions.set('sess-1', session)
  if (current) sessionStore.currentSessionId = 'sess-1'
  const disconnect = vi.spyOn(pollingStore, 'disconnectSession').mockResolvedValue()
  uiStore.showModal('manage-session', { session, ...data })
  await flush()
  return { router, sessionStore, uiStore, disconnect, session }
}

const click = async (re) => { await fireEvent.click(screen.getByText(re)); await flush() }

describe('End Session: session page (unchanged)', () => {
  it('terminates, clears the current session and navigates to the Overview start page', async () => {
    const { router, sessionStore, disconnect } = await setup({ initialRoute: '/session/sess-1' })
    await click(/end session/i)
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/terminate')
    expect(disconnect).toHaveBeenCalled()
    expect(sessionStore.currentSessionId).toBeNull()
    expect(router.currentRoute.value.path).toBe('/overview')
  })

  it('still navigates away when terminate fails', async () => {
    apiMock.post.mockRejectedValue(new Error('boom'))
    const { router, sessionStore } = await setup({ initialRoute: '/session/sess-1' })
    await click(/end session/i)
    expect(sessionStore.currentSessionId).toBeNull()
    expect(router.currentRoute.value.path).toBe('/overview')
  })

  it('ending a non-current session stays on the route', async () => {
    const { router, sessionStore } = await setup({ initialRoute: '/project/proj-1', current: false })
    await click(/end session/i)
    expect(apiMock.post).toHaveBeenCalled()
    expect(sessionStore.currentSessionId).toBeNull()
    expect(router.currentRoute.value.path).toBe('/project/proj-1')
  })
})

describe('Mark Unread: session page (unchanged)', () => {
  it('current session: navigates to its project (no disconnect needed, #2472)', async () => {
    const { router, sessionStore, disconnect } = await setup({
      initialRoute: '/session/sess-1', sessionOverrides: { last_completion_at: '2026-01-01T00:00:00Z', last_viewed_at: '2026-01-02T00:00:00Z', finished_turn_count: 1, read_up_to: 1 },
    })
    vi.spyOn(sessionStore, 'isUnreviewed').mockReturnValue(false)
    vi.spyOn(sessionStore, 'markUnread').mockResolvedValue()
    await click(/mark unread/i)
    expect(disconnect).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/project/proj-1')
  })
})

describe('Delete session (unchanged on the session page)', () => {
  it('navigates to the Overview start page when deleting the session whose page is open', async () => {
    const { router, sessionStore } = await setup({ initialRoute: '/session/sess-1' })
    vi.spyOn(sessionStore, 'deleteSession').mockResolvedValue(['sess-1'])
    await fireEvent.click(screen.getAllByText(/^delete session$/i)[0])
    await flush()
    await fireEvent.click(document.querySelector('.modal-footer .btn-danger'))
    await flush()
    expect(router.currentRoute.value.path).toBe('/overview')
  })
})

describe.each([
  ['explicit fromPortfolio option', '/portfolio?project=proj-1', true],
  ['route fallback (no option)', '/portfolio?project=proj-1', false],
])('opened from the Portfolio via %s', (_label, initialRoute, withOption) => {
  const notifyData = () => {
    const notify = vi.fn()
    return { notify, data: withOption ? { fromPortfolio: true, notify } : {} }
  }

  it('End Session keeps the route and the current session, and notifies success', async () => {
    const { notify, data } = notifyData()
    const { router, sessionStore, disconnect } = await setup({ initialRoute, data })
    await click(/end session/i)
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/terminate')
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=proj-1')
    expect(sessionStore.currentSessionId).toBe('sess-1')
    expect(disconnect).not.toHaveBeenCalled()
    if (withOption) expect(notify).toHaveBeenCalledWith({ kind: 'success', text: 'Ended Alpha' })
  })

  it('End Session failure: no navigation, error notice', async () => {
    apiMock.post.mockRejectedValue({ data: { detail: 'nope' } })
    const { notify, data } = notifyData()
    const { router, sessionStore } = await setup({ initialRoute, data })
    await click(/end session/i)
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=proj-1')
    expect(sessionStore.currentSessionId).toBe('sess-1')
    if (withOption) expect(notify).toHaveBeenCalledWith({ kind: 'danger', text: 'Could not end Alpha: nope' })
  })

  it('Mark Unread does not navigate or disconnect', async () => {
    const { data } = notifyData()
    const { router, sessionStore, disconnect } = await setup({
      initialRoute, data, sessionOverrides: { last_completion_at: '2026-01-01T00:00:00Z', last_viewed_at: '2026-01-02T00:00:00Z', finished_turn_count: 1, read_up_to: 1 },
    })
    vi.spyOn(sessionStore, 'isUnreviewed').mockReturnValue(false)
    const mark = vi.spyOn(sessionStore, 'markUnread').mockResolvedValue()
    await click(/mark unread/i)
    expect(mark).toHaveBeenCalledWith('sess-1')
    expect(disconnect).not.toHaveBeenCalled()
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=proj-1')
  })

  it('Delete session stays on the Portfolio', async () => {
    const { data } = notifyData()
    const { router, sessionStore } = await setup({ initialRoute, data })
    const del = vi.spyOn(sessionStore, 'deleteSession').mockResolvedValue(['sess-1'])
    await fireEvent.click(screen.getAllByText(/^delete session$/i)[0])
    await flush()
    await fireEvent.click(document.querySelector('.modal-footer .btn-danger'))
    await flush()
    expect(del).toHaveBeenCalledWith('sess-1')
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=proj-1')
  })
})
