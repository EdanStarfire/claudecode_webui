import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PermissionPrompt from '@/components/messages/tools/PermissionPrompt.vue'
import { useSessionStore } from '@/stores/session'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))

// Issue #2483: per-question notes through the real in-session prompt and handler.
const QS = [
  { question: 'Which approach?', options: [{ label: 'A' }, { label: 'B' }] },
  { question: 'Which areas?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] }
]
const tool = () => ({
  id: 'use-q', name: 'AskUserQuestion', input: { questions: QS }, status: 'permission_required',
  backendStatus: 'awaiting_permission', permissionRequestId: 'req-q', suggestions: [], isExpanded: true
})

async function setup() {
  const r = renderWithStores(PermissionPrompt, { props: { toolCall: tool() } })
  useSessionStore(r.pinia).currentSessionId = 'sess-1'
  await flushPromises()
  return r.container
}
const submit = async (c) => {
  await fireEvent.click([...c.querySelectorAll('button')].find((b) => /Submit Answers/.test(b.textContent)))
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach((fn) => fn.mockReset())
  apiMock.post.mockResolvedValue({})
})

describe('question notes in the in-session prompt (#2483)', () => {
  it('no notes: updated_input has no annotations key', async () => {
    const c = await setup()
    await fireEvent.click(c.querySelector('#q0-opt1'))
    await fireEvent.click(c.querySelector('#q1-opt0'))
    await submit(c)
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/permission/req-q', {
      decision: 'allow', updated_input: { questions: QS, answers: { 'Which approach?': 'B', 'Which areas?': 'X' } }
    })
  })

  it('notes are keyed by their own question; whitespace-only notes are omitted', async () => {
    const c = await setup()
    await fireEvent.click(c.querySelector('#q0-opt1'))
    await fireEvent.click(c.querySelector('#q1-opt0'))
    const toggles = c.querySelectorAll('[data-testid="question-note-toggle"]')
    await fireEvent.click(toggles[0])
    await fireEvent.click(c.querySelectorAll('[data-testid="question-note-toggle"]')[0])
    await fireEvent.update(c.querySelectorAll('[data-testid="question-note"]')[0], '  keep the old endpoint ')
    await fireEvent.update(c.querySelectorAll('[data-testid="question-note"]')[1], '   ')
    await submit(c)
    const body = apiMock.post.mock.calls[0][1]
    expect(body.updated_input.annotations).toEqual({ 'Which approach?': { notes: 'keep the old endpoint' } })
    expect(JSON.stringify(body)).not.toContain('preview')
  })
})
