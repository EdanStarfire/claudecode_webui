import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { fireEvent, screen } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import InputArea from '@/components/messages/InputArea.vue'
import { createAttachments } from '@/composables/useAttachments'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({
  api: apiMock, getAuthToken: vi.fn().mockReturnValue(null), setAuthToken: vi.fn(), triggerReauth: vi.fn(),
}))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))
vi.mock('@/composables/useSessionState', () => ({
  useSessionState: () => ({ isStarting: ref(false), isPaused: ref(false), isActive: ref(true), isError: ref(false) }),
}))

// Issue #2532 (T5): the session message box and the Portfolio reply bar share one attachment list per session; what the
// panel attached is sent from here with the exact same payload, and the list is empty afterwards.
const SESSION_ID = 'sess-1'

async function setup() {
  const { pinia } = renderWithStores(InputArea, {
    provide: { viewSessionId: ref(SESSION_ID), pendingResourceAttachment: ref(null) },
    stubs: { SlashCommandDropdown: true },
  })
  const { useSessionStore } = await import('@/stores/session')
  const { usePollingStore } = await import('@/stores/polling')
  const sessionStore = useSessionStore(pinia)
  const wsStore = usePollingStore(pinia)
  sessionStore.currentSessionId = SESSION_ID
  wsStore.sessionHasEverConnected = true
  await nextTick()
  return { sessionStore, wsStore }
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach((fn) => fn.mockReset())
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:t'); globalThis.URL.revokeObjectURL = vi.fn()
  globalThis.fetch = vi.fn(async (u, { body }) => ({ ok: true, status: 200, json: async () => ({ file: { original_name: body.get('file').name, stored_path: '/p/x', size_bytes: 1024, resource_id: 'rid' } }) }))
})
afterEach(() => { delete globalThis.fetch })

describe('InputArea shares the attachment list with the turn panel', () => {
  it('shows attachments added through the shared API and sends them with the shared payload, then the list is empty', async () => {
    const { sessionStore, wsStore } = await setup()
    const send = vi.spyOn(wsStore, 'sendMessage').mockResolvedValue({ success: true })
    createAttachments({ sessionStore }).addFiles(SESSION_ID, [new File(['x'], 'from-panel.png', { type: 'image/png' })])
    await nextTick()
    expect(screen.getByText('from-panel.png')).toBeTruthy()
    await fireEvent.click(screen.getByTestId('send-button'))
    await flushPromises()
    expect(send).toHaveBeenCalledTimes(1)
    const [content, meta] = send.mock.calls[0]
    expect(content).toContain('Please analyze these attached files:')
    expect(meta).toEqual({ attachments: [{ filename: 'from-panel.png', resource_id: 'rid', size: 1, type: 'image/png', stored_path: '/p/x' }] })
    expect(sessionStore.getAttachments(SESSION_ID)).toEqual([])
  })
  it('a failed send keeps the attachments (and the text)', async () => {
    const { sessionStore, wsStore } = await setup()
    vi.spyOn(wsStore, 'sendMessage').mockResolvedValue({ success: false, error: 'nope' })
    createAttachments({ sessionStore }).addFiles(SESSION_ID, [new File(['x'], 'keep.txt', { type: 'text/plain' })])
    await nextTick()
    await fireEvent.click(screen.getByTestId('send-button'))
    await flushPromises()
    expect(sessionStore.getAttachments(SESSION_ID)).toHaveLength(1)
  })
})
