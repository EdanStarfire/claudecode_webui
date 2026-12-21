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

const hideMock = vi.hoisted(() => vi.fn())
vi.mock('bootstrap/js/dist/modal', () => ({
  default: class ModalStub {
    show() {}
    hide() { hideMock() }
    dispose() {}
  }
}))

async function flush() {
  await new Promise(r => setTimeout(r, 0))
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  hideMock.mockReset()
  apiMock.get.mockResolvedValue({ has_history: false, has_archives: false })
})

// Opens the Manage modal on session 's1' and advances to the reset confirmation view.
async function openResetConfirmation(currentId) {
  const { pinia } = renderWithStores(SessionManageModal)
  await flush() // let the dynamic bootstrap Modal import resolve

  const { useSessionStore } = await import('@/stores/session')
  const { useUIStore } = await import('@/stores/ui')
  const { usePollingStore } = await import('@/stores/polling')
  const sessionStore = useSessionStore(pinia)
  const uiStore = useUIStore(pinia)
  const pollingStore = usePollingStore(pinia)
  const session = makeSession({ session_id: 's1' })
  sessionStore.sessions.set('s1', session)
  sessionStore.currentSessionId = currentId

  const calls = []
  vi.spyOn(pollingStore, 'disconnectSession').mockImplementation(async () => {
    calls.push('disconnect')
  })
  vi.spyOn(pollingStore, 'resetSessionCursor').mockImplementation(id => {
    calls.push(`cursor:${id}`)
  })
  // selectSession runs for real: it only reaches connectSession if currentSessionId was cleared first
  vi.spyOn(pollingStore, 'connectSession').mockImplementation(async id => {
    calls.push(`connect:${id}`)
  })

  uiStore.showModal('manage-session', { session })
  await flush()
  await fireEvent.click(screen.getByText('Reset Session'))
  await flush()
  return { sessionStore, pollingStore, calls }
}

describe('SessionManageModal — confirmResetSession characterization (issue #2458)', () => {
  it('posts /reset for a non-current session without reconnecting, then hides the modal', async () => {
    apiMock.post.mockResolvedValue({ success: true })
    const { sessionStore, pollingStore, calls } = await openResetConfirmation('other')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()

    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s1/reset')
    expect(pollingStore.disconnectSession).not.toHaveBeenCalled()
    expect(pollingStore.resetSessionCursor).not.toHaveBeenCalled()
    expect(calls).toEqual([])
    expect(sessionStore.currentSessionId).toBe('other')
    expect(hideMock).toHaveBeenCalledTimes(1)
  })

  it('reconnects the current session in order: disconnect, cursor reset, current cleared, reselect', async () => {
    apiMock.post.mockResolvedValue({ success: true })
    const { sessionStore, calls } = await openResetConfirmation('s1')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()

    expect(calls).toEqual(['disconnect', 'cursor:s1', 'connect:s1'])
    expect(sessionStore.currentSessionId).toBe('s1')
    expect(hideMock).toHaveBeenCalledTimes(1)
  })

  it('shows the failure message, returns to the main view and does not hide on success:false', async () => {
    apiMock.post.mockResolvedValue({ success: false, error: 'nope' })
    const { pollingStore } = await openResetConfirmation('s1')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()

    expect(screen.getByText('Failed to reset session: nope')).toBeTruthy()
    expect(screen.getByText('Manage Session')).toBeTruthy()
    expect(pollingStore.disconnectSession).not.toHaveBeenCalled()
    expect(hideMock).not.toHaveBeenCalled()
  })

  it('falls back to detail, then the default text, when success:false carries no error', async () => {
    apiMock.post.mockResolvedValue({ success: false })
    await openResetConfirmation('other')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()

    expect(screen.getByText('Failed to reset session: Failed to reset session')).toBeTruthy()
  })

  it('shows data.detail from a thrown request error and does not hide', async () => {
    apiMock.post.mockRejectedValue(Object.assign(new Error('boom'), { data: { detail: 'bad state' } }))
    const { pollingStore } = await openResetConfirmation('s1')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()

    expect(screen.getByText('Error resetting session: bad state')).toBeTruthy()
    expect(screen.getByText('Manage Session')).toBeTruthy()
    expect(pollingStore.disconnectSession).not.toHaveBeenCalled()
    expect(hideMock).not.toHaveBeenCalled()
  })

  it('falls back to error.message when the thrown error has no data.detail', async () => {
    apiMock.post.mockRejectedValue(new Error('network down'))
    await openResetConfirmation('other')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()

    expect(screen.getByText('Error resetting session: network down')).toBeTruthy()
  })

  it('shows the loading message while the request is in flight', async () => {
    let resolve
    apiMock.post.mockReturnValue(new Promise(r => { resolve = r }))
    await openResetConfirmation('other')

    await fireEvent.click(screen.getByText('Confirm Reset'))
    await flush()
    expect(screen.getByText('Resetting session...')).toBeTruthy()

    resolve({ success: true })
    await flush()
    expect(screen.queryByText('Resetting session...')).toBeNull()
  })
})
