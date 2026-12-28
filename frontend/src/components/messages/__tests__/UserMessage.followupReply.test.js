import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { renderWithStores } from '@/test-utils/render'
import UserMessage from '@/components/messages/UserMessage.vue'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  getAuthToken: vi.fn().mockReturnValue(null),
}))

const FULL = 'The owner is replying to one of your follow-ups.\nFollow-up id: f1\nWhat: Review PR\n\nThe owner\'s reply (everything below, unchanged):\nEU-only'
const MarkdownViewStub = { props: ['content'], template: '<div class="markdown-stub">{{ content }}</div>', methods: { addEventListener() {}, removeEventListener() {} } }
const mountMsg = (m) => renderWithStores(UserMessage, { props: { message: m }, stubs: { MarkdownView: MarkdownViewStub } })

beforeEach(() => setActivePinia(createPinia()))

describe('UserMessage reply to a follow-up (issue #2637)', () => {
  it('shows a context line and the owner text; the full message is folded and expandable', () => {
    const m = { id: 'u1', type: 'user', content: FULL, timestamp: 1700000000, metadata: { followup_reply: { what: 'Review PR', text: 'EU-only' } } }
    const { wrapper } = mountMsg(m)
    expect(wrapper.find('[data-testid="followup-reply-context"]').text()).toBe('Reply to follow-up: Review PR')
    expect(wrapper.find('.markdown-stub').text()).toBe('EU-only')
    const fold = wrapper.find('[data-testid="followup-reply-fold"]')
    expect(fold.element.open).toBe(false)
    expect(wrapper.find('[data-testid="followup-reply-received"]').text()).toBe(FULL)
    expect(m.content).toBe(FULL)
  })

  it('older and plain messages keep the unchanged bubble', () => {
    const { wrapper } = mountMsg({ id: 'u2', type: 'user', content: 'hello', timestamp: 1700000000, metadata: {} })
    expect(wrapper.find('[data-testid="followup-reply-context"]').exists()).toBe(false)
    expect(wrapper.find('.markdown-stub').text()).toBe('hello')
  })
})
