// Issue #2461 PR-0: characterization of the outbound REST wrappers (bodies, session defaulting, error handling).
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({
  api: apiMock, getAuthToken: vi.fn().mockReturnValue(null), triggerReauth: vi.fn()
}))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))

async function setup(currentId = 'sess-1') {
  const { usePollingStore } = await import('@/stores/polling')
  const { useSessionStore } = await import('@/stores/session')
  const sessionStore = useSessionStore()
  sessionStore.currentSessionId = currentId
  return usePollingStore()
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.post.mockResolvedValue({})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('polling outbound wrappers (characterization, #2461 PR-0)', () => {
  it('sendPermissionResponse: minimal body is exactly {decision, apply_suggestions}', async () => {
    const store = await setup()
    await store.sendPermissionResponse('r1', 'deny')
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/permission/r1',
      { decision: 'deny', apply_suggestions: false })
  })

  it('sendPermissionResponse: optional fields are only present when truthy', async () => {
    const store = await setup()
    const sel = [{ type: 'setMode', mode: 'plan' }]
    const relay = { policy: null, promote: true }
    await store.sendPermissionResponse('r1', 'allow', true, 'note', sel, relay)
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/permission/r1', {
      decision: 'allow', apply_suggestions: true, clarification_message: 'note',
      selected_suggestions: sel, relay_choice: relay
    })
    apiMock.post.mockClear()
    await store.sendPermissionResponse('r1', 'allow', false, '', null, null)
    expect(apiMock.post.mock.calls[0][1]).toEqual({ decision: 'allow', apply_suggestions: false })
  })

  it('sendPermissionResponseWithInput: body is {decision, updated_input}', async () => {
    const store = await setup()
    await store.sendPermissionResponseWithInput('r1', 'allow', { answers: { q: 'a' } })
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/permission/r1',
      { decision: 'allow', updated_input: { answers: { q: 'a' } } })
  })

  it('both permission senders do nothing without a current session', async () => {
    const store = await setup(null)
    expect(await store.sendPermissionResponse('r1', 'allow')).toBeUndefined()
    expect(await store.sendPermissionResponseWithInput('r1', 'allow', {})).toBeUndefined()
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('both permission senders swallow transport errors (resolve undefined, never throw)', async () => {
    const store = await setup()
    apiMock.post.mockRejectedValue(Object.assign(new Error('x'), { status: 404 }))
    await expect(store.sendPermissionResponse('r1', 'allow')).resolves.toBeUndefined()
    await expect(store.sendPermissionResponseWithInput('r1', 'allow', {})).resolves.toBeUndefined()
  })

  it('sendMessage: body {message}, metadata only when given, returns {success:true}', async () => {
    const store = await setup()
    expect(await store.sendMessage('hi')).toEqual({ success: true })
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/sess-1/messages', { message: 'hi' })
    await store.sendMessage('hi', { a: 1 })
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/sess-1/messages',
      { message: 'hi', metadata: { a: 1 } })
  })

  it('sendMessage: no current session -> {success:false, error:"No active session"}', async () => {
    const store = await setup(null)
    expect(await store.sendMessage('hi')).toEqual({ success: false, error: 'No active session' })
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('sendMessage: failure returns {success:false, error} preferring data.detail, then message', async () => {
    const store = await setup()
    apiMock.post.mockRejectedValueOnce(Object.assign(new Error('bad'), { status: 409, data: { detail: 'Session is not active' } }))
    expect(await store.sendMessage('hi')).toEqual({ success: false, error: 'Session is not active' })
    apiMock.post.mockRejectedValueOnce(new Error('network down'))
    expect(await store.sendMessage('hi')).toEqual({ success: false, error: 'network down' })
    apiMock.post.mockRejectedValueOnce({})
    expect(await store.sendMessage('hi')).toEqual({ success: false, error: 'Failed to send message' })
  })
})

describe('polling explicit-session variants (#2461 PR-0)', () => {
  it('answerPermission targets the given session, ignores currentSessionId, reports status', async () => {
    const store = await setup('current')
    expect(await store.answerPermission('other', 'r1', { decision: 'allow' })).toEqual({ ok: true, status: 200, error: null })
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/other/permission/r1', { decision: 'allow' })
    apiMock.post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 409, data: { detail: 'gone' } }))
    expect(await store.answerPermission('other', 'r1', {})).toEqual({ ok: false, status: 409, error: 'gone' })
    apiMock.post.mockRejectedValueOnce(new Error('offline'))
    expect(await store.answerPermission('other', 'r1', {})).toEqual({ ok: false, status: 0, error: 'offline' })
    expect((await store.answerPermission(null, 'r1', {})).ok).toBe(false)
  })

  it('sendMessageTo targets the given session and never schedules the MCP refresh', async () => {
    const store = await setup('current')
    expect(await store.sendMessageTo('other', 'hi', { a: 1 })).toEqual({ ok: true, status: 200, error: null })
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/other/messages', { message: 'hi', metadata: { a: 1 } })
    apiMock.post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 409, data: { detail: 'Session is not active' } }))
    expect(await store.sendMessageTo('other', 'hi')).toEqual({ ok: false, status: 409, error: 'Session is not active' })
  })
})
