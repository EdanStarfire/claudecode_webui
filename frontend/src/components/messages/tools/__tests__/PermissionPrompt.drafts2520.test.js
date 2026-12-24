import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'
import { fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import PermissionPrompt from '@/components/messages/tools/PermissionPrompt.vue'
import PortfolioTurnQuestion from '@/components/portfolio/PortfolioTurnQuestion.vue'
import PortfolioTurnAnswer from '@/components/portfolio/PortfolioTurnAnswer.vue'
import { useSessionStore } from '@/stores/session'
import { useDraftStore } from '@/stores/drafts'
import { useMessageStore } from '@/stores/message'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))

// Issue #2520: the session prompts read and write the shared draft store (AC2, AC7, T3, T4); the panel's blocks map to the same draft.
const SID = 'sess-1'
const QS = [
  { question: 'Which approach?', options: [{ label: 'A' }, { label: 'B' }] },
  { question: 'Which areas?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
]
const questionTool = () => ({ id: 'use-q', name: 'AskUserQuestion', input: { questions: QS }, status: 'permission_required', permissionRequestId: 'req-q', suggestions: [], isExpanded: true })
const permTool = () => ({
  id: 'use-p', name: 'Bash', input: { command: 'ls' }, status: 'permission_required', permissionRequestId: 'req-p', isExpanded: true,
  suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }, { toolName: 'Bash', ruleContent: 'pwd' }] }],
})

// panel-side controller stub backed by the same store (what createPortfolioTurnPanel exposes, keyed by the panel's session)
const panelCtl = (drafts) => ({
  answers: {}, answer: vi.fn(), keptDraft: () => null,
  permissionDraft: (rid) => drafts.permission(SID, rid), setPermissionDraft: (rid, d) => drafts.setPermission(SID, rid, d),
  questionDraft: (rid) => drafts.question(SID, rid), setQuestionDraft: (rid, d) => drafts.setQuestion(SID, rid, d),
})
const qPrompt = { kind: 'question', requestId: 'req-q', questions: QS, inputQuestions: QS, answerable: true }
const pPrompt = { kind: 'permission', requestId: 'req-p', tool: 'Bash', input: { command: 'ls' }, suggestions: [], answerable: true, command: 'ls' }

async function session(tool) {
  const r = renderWithStores(PermissionPrompt, { props: { toolCall: tool } })
  useSessionStore(r.pinia).currentSessionId = SID
  await flushPromises()
  return r
}
const remount = async (pinia, tool) => {
  const w = mount(PermissionPrompt, { props: { toolCall: tool }, global: { plugins: [pinia] }, attachTo: document.body })
  await flushPromises()
  return w
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach((fn) => fn.mockReset())
  apiMock.post.mockResolvedValue({})
})

describe('session permission prompt (#2520)', () => {
  it('guidance and unchecked suggestions survive unmounting (UC4)', async () => {
    const r = await session(permTool())
    await fireEvent.click(r.container.querySelector('.guidance-link'))
    await fireEvent.update(r.container.querySelector('.guidance-textarea'), 'use pwd instead')
    await fireEvent.click(r.container.querySelector('#sg-use-p-0-1'))
    r.wrapper.unmount()
    const drafts = useDraftStore(r.pinia)
    expect(drafts.permission(SID, 'req-p')).toEqual({ note: 'use pwd instead', checked: { '0-0': true, '0-1': false } })
    const w = await remount(r.pinia, permTool())
    expect(w.find('.guidance-textarea').element.value).toBe('use pwd instead')
    expect(w.find('#sg-use-p-0-0').element.checked).toBe(true)
    expect(w.find('#sg-use-p-0-1').element.checked).toBe(false)
    w.unmount()
  })
  it('the panel Deny note shows in the session prompt, and the reverse (T3)', async () => {
    const r = await session(permTool())
    const drafts = useDraftStore(r.pinia)
    const panel = mount(PortfolioTurnAnswer, { props: { prompt: pPrompt, ctl: panelCtl(drafts), sessionState: 'paused' }, global: { plugins: [r.pinia] } })
    await panel.find('[data-testid="turn-deny-note"]').setValue('from the panel')
    expect(drafts.permission(SID, 'req-p').note).toBe('from the panel')
    r.wrapper.unmount()
    const w = await remount(r.pinia, permTool())
    expect(w.find('.guidance-textarea').element.value).toBe('from the panel')
    await w.find('.guidance-textarea').setValue('from the session')
    await panel.vm.$nextTick()
    expect(panel.find('[data-testid="turn-deny-note"]').element.value).toBe('from the session')
    w.unmount(); panel.unmount()
  })
  it('answering consumes the draft (T3, AC4); an untouched prompt stores nothing', async () => {
    const r = await session(permTool())
    const drafts = useDraftStore(r.pinia)
    expect(drafts.hasRequest(SID, 'req-p')).toBe(false)
    await fireEvent.click(r.container.querySelector('.guidance-link'))
    await fireEvent.update(r.container.querySelector('.guidance-textarea'), 'no')
    expect(drafts.hasRequest(SID, 'req-p')).toBe(true)
    await fireEvent.click(r.container.querySelector('[data-testid="permission-deny-button"]'))
    await flushPromises()
    expect(drafts.hasRequest(SID, 'req-p')).toBe(false)
  })
  it('a prompt resolved elsewhere (status leaves permission_required) drops its draft (T5)', async () => {
    const messages = useMessageStore()
    const drafts = useDraftStore()
    messages.applyRecord(SID, { type: 'tool_call', tool_use_id: 'use-p', name: 'Bash', input: {}, status: 'awaiting_permission', request_id: 'req-p', permission: { suggestions: [] } }, 'live')
    drafts.setPermission(SID, 'req-p', { note: 'stale' })
    messages.applyRecord(SID, { type: 'tool_call', tool_use_id: 'use-p', name: 'Bash', input: {}, status: 'running', request_id: 'req-p' }, 'live')
    expect(drafts.hasRequest(SID, 'req-p')).toBe(false)
  })
})

describe('session question prompt and the panel share one draft (#2520, AC7, T4)', () => {
  it('selections, own words and notes made in the session unmount/remount intact', async () => {
    const r = await session(questionTool())
    const c = r.container
    await fireEvent.click(c.querySelector('#q0-opt1'))
    await fireEvent.click(c.querySelector('#q1-opt0'))
    await fireEvent.click(c.querySelector('#q1-other'))
    await fireEvent.update(c.querySelector('.other-input input'), 'custom')
    await fireEvent.click(c.querySelector('[data-testid="question-note-toggle"]'))
    await fireEvent.update(c.querySelector('[data-testid="question-note"]'), 'because')
    r.wrapper.unmount()
    const w = await remount(r.pinia, questionTool())
    expect(w.find('#q0-opt1').element.checked).toBe(true)
    expect(w.find('#q1-opt0').element.checked).toBe(true)
    expect(w.find('#q1-other').element.checked).toBe(true)
    expect(w.find('.other-input input').element.value).toBe('custom')
    expect(w.find('[data-testid="question-note"]').element.value).toBe('because')
    w.unmount()
  })
  it('panel -> session: a selection, own words and a note made in the panel show on the question card', async () => {
    const r = await session(questionTool())
    const drafts = useDraftStore(r.pinia)
    r.wrapper.unmount()
    const panel = mount(PortfolioTurnQuestion, { props: { prompt: qPrompt, ctl: panelCtl(drafts), sessionState: 'paused' }, global: { plugins: [r.pinia] } })
    const opts = panel.findAll('[data-testid="turn-option"]')
    await opts[2].trigger('click') // question 2, option X (multi): no one-click send
    await panel.findAll('[data-testid="turn-own-words"]')[0].setValue('my own words')
    await panel.findAll('[data-testid="turn-note-toggle"]')[0].trigger('click')
    await panel.find('[data-testid="turn-note"]').setValue('panel note')
    expect(drafts.question(SID, 'req-q')).toEqual({
      selections: { 0: '__OTHER__', 1: ['X'] }, otherTexts: { 0: 'my own words' }, notes: { 0: 'panel note' },
    })
    const w = await remount(r.pinia, questionTool())
    expect(w.find('#q0-other').element.checked).toBe(true)
    expect(w.find('.other-input input').element.value).toBe('my own words')
    expect(w.find('#q1-opt0').element.checked).toBe(true)
    expect(w.find('[data-testid="question-note"]').element.value).toBe('panel note')
    // session -> panel: pick a preset in the session, the panel highlights it
    await w.find('#q0-opt1').setValue(true)
    await panel.vm.$nextTick()
    expect(panel.findAll('[data-testid="turn-option"]')[1].attributes('aria-pressed')).toBe('true')
    w.unmount(); panel.unmount()
  })
  it('submitting from the session consumes the draft', async () => {
    const r = await session(questionTool())
    const drafts = useDraftStore(r.pinia)
    await fireEvent.click(r.container.querySelector('#q0-opt0'))
    await fireEvent.click(r.container.querySelector('#q1-opt1'))
    expect(drafts.hasRequest(SID, 'req-q')).toBe(true)
    await fireEvent.click([...r.container.querySelectorAll('button')].find((b) => /Submit Answers/.test(b.textContent)))
    await flushPromises()
    expect(drafts.hasRequest(SID, 'req-q')).toBe(false)
  })
})
