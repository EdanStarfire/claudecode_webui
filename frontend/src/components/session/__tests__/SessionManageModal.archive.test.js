import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import SessionManageModal from '@/components/session/SessionManageModal.vue'
import { makeSession } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('bootstrap/js/dist/modal', () => ({
  default: class ModalStub {
    show() {}
    hide() {}
    dispose() {}
  }
}))

const flush = () => new Promise(r => setTimeout(r, 0))

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.get.mockResolvedValue({ has_history: false, has_archives: false, descendants: [] })
})

// Issue #2512: the reset/delete confirmations state that no archive is kept when archiving is off.
async function open(sessionOverrides, buttonText, effective) {
  const { pinia } = renderWithStores(SessionManageModal)
  await flush()
  const { useSessionStore } = await import('@/stores/session')
  const { useUIStore } = await import('@/stores/ui')
  const sessionStore = useSessionStore(pinia)
  const session = makeSession({ session_id: 's1', ...sessionOverrides })
  sessionStore.sessions.set('s1', session)
  if (effective) {
    apiMock.get.mockImplementation(async url =>
      url === '/api/sessions/s1'
        ? { session, effective_config: effective }
        : { has_history: false, has_archives: false, descendants: [] })
  }
  useUIStore(pinia).showModal('manage-session', { session })
  await flush()
  await fireEvent.click(screen.getByText(buttonText))
  await flush()
}

describe('SessionManageModal — archive_on_reset_delete wording (issue #2512)', () => {
  it('reset: no notice when archiving is on (default, field absent)', async () => {
    await open({ config: {} }, 'Reset Session')
    expect(screen.queryByTestId('no-archive-notice')).toBeNull()
  })

  it('reset: states that no archive is kept when the session config turns it off', async () => {
    await open({ config: { archive_on_reset_delete: false } }, 'Reset Session')
    expect(screen.getByTestId('no-archive-notice').textContent).toContain('no archive will be kept')
  })

  it('delete: keeps the archive wording when on', async () => {
    await open({ config: {} }, 'Delete Session')
    expect(screen.getByText(/and all archive data/)).toBeTruthy()
    expect(screen.queryByTestId('no-archive-notice')).toBeNull()
  })

  it('delete: says no archive is kept when off and drops the archive-data phrase', async () => {
    await open({ config: { archive_on_reset_delete: false } }, 'Delete Session')
    expect(screen.getByTestId('no-archive-notice').textContent).toContain('no archive will be kept')
    expect(screen.queryByText(/and all archive data/)).toBeNull()
  })

  it('uses the resolved effective config of a template-linked session', async () => {
    await open({ template_id: 't1', config: {} }, 'Reset Session', { archive_on_reset_delete: false })
    expect(screen.getByTestId('no-archive-notice')).toBeTruthy()
  })
})
