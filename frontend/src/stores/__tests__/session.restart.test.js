import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { makeSession } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
const pollingMock = vi.hoisted(() => ({
  connectSession: vi.fn().mockResolvedValue(undefined),
  disconnectSession: vi.fn().mockResolvedValue(undefined),
  resetSessionCursor: vi.fn(),
  markSessionArchived: vi.fn()
}))
vi.mock('@/stores/polling', () => ({ usePollingStore: vi.fn(() => pollingMock) }))

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  Object.values(pollingMock).forEach(fn => fn.mockClear())
})

async function storeWith(currentId) {
  const { useSessionStore } = await import('@/stores/session')
  const store = useSessionStore()
  store.sessions.set('s1', makeSession({ session_id: 's1' }))
  store.currentSessionId = currentId
  return store
}

describe('sessionStore.restartSession (issue #2441)', () => {
  it('posts /restart, returns the response and leaves a non-current session alone', async () => {
    apiMock.post.mockResolvedValue({ success: true })
    const store = await storeWith('other')
    const res = await store.restartSession('s1')
    expect(res).toEqual({ success: true })
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s1/restart')
    expect(pollingMock.disconnectSession).not.toHaveBeenCalled()
    expect(store.currentSessionId).toBe('other')
  })

  it('reconnects the current session: disconnect, reset cursor, clear current, reselect', async () => {
    apiMock.post.mockResolvedValue({ success: true })
    apiMock.get.mockResolvedValue({})
    const store = await storeWith('s1')
    await store.restartSession('s1')
    expect(pollingMock.disconnectSession).toHaveBeenCalledTimes(1)
    expect(pollingMock.resetSessionCursor).toHaveBeenCalledWith('s1')
    // currentSessionId was cleared so the real selectSession re-ran and reconnected
    await vi.waitFor(() => expect(pollingMock.connectSession).toHaveBeenCalledWith('s1'))
    expect(store.currentSessionId).toBe('s1')
  })

  it('does not reconnect when the response is not successful', async () => {
    apiMock.post.mockResolvedValue({ success: false, error: 'nope' })
    const store = await storeWith('s1')
    const res = await store.restartSession('s1')
    expect(res.error).toBe('nope')
    expect(pollingMock.disconnectSession).not.toHaveBeenCalled()
    expect(store.currentSessionId).toBe('s1')
  })

  it('propagates request failures', async () => {
    apiMock.post.mockRejectedValue(new Error('down'))
    const store = await storeWith('s1')
    await expect(store.restartSession('s1')).rejects.toThrow('down')
    expect(pollingMock.disconnectSession).not.toHaveBeenCalled()
  })
})
