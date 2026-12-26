import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import SessionManageModal from '@/components/session/SessionManageModal.vue'
import { makeSession } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('bootstrap/js/dist/modal', () => ({ default: class ModalStub { show() {} hide() {} dispose() {} } }))

const flush = () => new Promise((r) => setTimeout(r, 0))

async function open(extra) {
  const { pinia } = renderWithStores(SessionManageModal, { routes: [{ path: '/', component: { template: '<div />' } }] })
  await flush()
  const { useSessionStore } = await import('@/stores/session')
  const { useUIStore } = await import('@/stores/ui')
  const session = makeSession({ session_id: 'sess-1', project_id: 'proj-1', ...extra })
  useSessionStore(pinia).sessions.set('sess-1', session)
  const notify = vi.fn()
  useUIStore(pinia).showModal('manage-session', { session, fromPortfolio: true, notify })
  await flush()
  return { notify, pinia }
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach((fn) => fn.mockReset())
  apiMock.get.mockResolvedValue({ has_history: false, has_archives: false })
  apiMock.post.mockResolvedValue({ success: true })
})
afterEach(() => vi.useRealTimers())

describe('SessionManageModal: stuck stopping (issue #2584)', () => {
  it.each([
    ['active', undefined],
    ['terminated', undefined],
    ['error', undefined],
  ])('%s: no stopping notice, no Force stop', async (state) => {
    await open({ state, state_changed_at: new Date(Date.now() - 600_000).toISOString() })
    expect(screen.queryByTestId('stopping-notice')).toBeNull()
    expect(screen.queryByTestId('force-stop')).toBeNull()
  })

  it('terminating for a short time: "Stopping…", no Force stop', async () => {
    await open({ state: 'terminating', state_changed_at: new Date(Date.now() - 3_000).toISOString() })
    expect(screen.getByTestId('stopping-notice').textContent).toContain('Stopping…')
    expect(screen.queryByTestId('force-stop')).toBeNull()
  })

  it('terminating past the threshold: "Stuck stopping" and a Force stop that terminates', async () => {
    const { notify } = await open({ state: 'terminating', state_changed_at: new Date(Date.now() - 60_000).toISOString() })
    expect(screen.getByTestId('stopping-notice').textContent).toContain('Stuck stopping')
    await fireEvent.click(screen.getByTestId('force-stop'))
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/terminate')
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success', text: expect.stringContaining('Force stopped') }))
  })

  it('falls back to updated_at for a session without state_changed_at', async () => {
    await open({ state: 'terminating', state_changed_at: undefined, updated_at: new Date(Date.now() - 60_000).toISOString() })
    expect(screen.getByTestId('force-stop')).toBeTruthy()
  })

  it('the notice flips to stuck while the modal stays open (clock tick)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    await open({ state: 'terminating', state_changed_at: new Date(Date.now() - 20_000).toISOString() })
    expect(screen.queryByTestId('force-stop')).toBeNull()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(screen.getByTestId('force-stop')).toBeTruthy()
  })
})
