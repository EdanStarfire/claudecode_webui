import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { renderWithStores } from '@/test-utils/render'
import InputArea from '@/components/messages/InputArea.vue'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({
  api: apiMock, getAuthToken: vi.fn().mockReturnValue(null), setAuthToken: vi.fn(), triggerReauth: vi.fn(),
}))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))
vi.mock('@/composables/useSessionState', () => ({
  useSessionState: () => ({ isStarting: ref(false), isPaused: ref(false), isActive: ref(true), isError: ref(false) }),
}))

// Characterization of InputArea's "Add to chat" (resource gallery -> attachment): the exact attachment object
// built from a registered resource. Pinned before the builder moved to utils/resourceAttachment.js (issue #2460).
const SESSION_ID = 'sess-1'

async function setup() {
  const pending = ref(null)
  const { pinia } = renderWithStores(InputArea, {
    provide: { viewSessionId: ref(SESSION_ID), pendingResourceAttachment: pending },
    stubs: { AttachmentList: true, SlashCommandDropdown: true },
  })
  const { useSessionStore } = await import('@/stores/session')
  const sessionStore = useSessionStore(pinia)
  sessionStore.currentSessionId = SESSION_ID
  const add = async (resource) => { pending.value = resource; await nextTick(); await nextTick() }
  return { sessionStore, add, pending }
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach((fn) => fn.mockReset())
})

describe('InputArea resource -> attachment', () => {
  it('builds the pre-uploaded reference for a text resource', async () => {
    const { sessionStore, add } = await setup()
    await add({ resource_id: 'r1', original_filename: 'report.md', title: 'Report', size_bytes: 42, format: 'md', file_path: '/data/report.md' })
    const list = sessionStore.getAttachments(SESSION_ID)
    expect(list).toHaveLength(1)
    expect(list[0]).toEqual({
      id: expect.stringMatching(/^\d+-[a-z0-9]+$/),
      resourceId: 'r1', name: 'report.md', size: 42, type: 'md', file: null, preview: null,
      uploading: false, progress: 100, uploaded: true,
      uploadedInfo: { id: 'r1', original_name: 'report.md', stored_path: '/data/report.md', size_bytes: 42 },
      error: null, isResourceReference: true,
    })
  })

  it('an image gets a preview URL; missing fields fall back (title, "Resource", octet-stream, API path, 0 bytes)', async () => {
    const { sessionStore, add } = await setup()
    await add({ resource_id: 'img', mime_type: 'image/png', title: 'Chart' })
    await add({ resource_id: 'bare' })
    const [img, bare] = sessionStore.getAttachments(SESSION_ID)
    expect(img).toMatchObject({
      name: 'Chart', type: 'application/octet-stream', size: 0, preview: `/api/sessions/${SESSION_ID}/resources/img`,
      uploadedInfo: { original_name: 'Chart', stored_path: `/api/sessions/${SESSION_ID}/resources/img`, size_bytes: 0 },
    })
    expect(bare).toMatchObject({ name: 'Resource', preview: null, uploadedInfo: { original_name: undefined } })
  })

  it('does not add the same resource twice and ignores a resource without an id', async () => {
    const { sessionStore, add } = await setup()
    await add({ resource_id: 'r1', original_filename: 'a.txt' })
    await add({ resource_id: 'r1', original_filename: 'a.txt' })
    await add({ original_filename: 'no-id.txt' })
    expect(sessionStore.getAttachments(SESSION_ID).map((a) => a.resourceId)).toEqual(['r1'])
  })
})
