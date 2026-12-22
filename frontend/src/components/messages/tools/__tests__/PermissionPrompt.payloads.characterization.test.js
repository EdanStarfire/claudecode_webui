// Issue #2461 PR-0: characterization of the exact REST payloads PermissionPrompt sends today.
// These pin behaviour before the builders move to utils/permissionAnswer.js; they must stay green unchanged.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen } from '@testing-library/vue'
import userEvent from '@testing-library/user-event'
import { renderWithStores } from '@/test-utils/render'
import PermissionPrompt from '@/components/messages/tools/PermissionPrompt.vue'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))

const URL = '/api/sessions/sess-1/permission/req-1'

const SUGGESTIONS = [
  { type: 'addRules', behavior: 'allow', destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }, { toolName: 'Read', ruleContent: '' }] },
  { type: 'addRules', behavior: 'allow', destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }, { toolName: 'Write', ruleContent: '/tmp/**' }] },
  { type: 'addDirectories', directories: ['/a', '/b'], destination: 'session' },
  { type: 'setMode', mode: 'acceptEdits', destination: 'session' }
]

const makeTool = (overrides = {}) => ({
  id: 'use-1', name: 'Bash', input: { command: 'ls' },
  status: 'permission_required', backendStatus: 'awaiting_permission',
  permissionRequestId: 'req-1', suggestions: [], isExpanded: true, ...overrides
})

async function mount(toolCall) {
  const result = renderWithStores(PermissionPrompt, { props: { toolCall } })
  const { useSessionStore } = await import('@/stores/session')
  useSessionStore(result.pinia).currentSessionId = 'sess-1'
  await new Promise(r => setTimeout(r, 0))
  return result
}

const lastPost = () => apiMock.post.mock.calls.at(-1)

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.post.mockResolvedValue({})
})

describe('PermissionPrompt payloads (characterization, #2461 PR-0)', () => {
  it('Approve (no suggestions): decision allow, apply_suggestions false, no extras', async () => {
    const user = userEvent.setup()
    await mount(makeTool())
    await user.click(screen.getByRole('button', { name: /^approve$/i }))
    expect(lastPost()).toEqual([URL, { decision: 'allow', apply_suggestions: false }])
  })

  it('Deny: decision deny, no clarification', async () => {
    const user = userEvent.setup()
    await mount(makeTool())
    await user.click(screen.getByTestId('permission-deny-button'))
    expect(lastPost()).toEqual([URL, { decision: 'deny', apply_suggestions: false }])
  })

  it('Deny with guidance: clarification_message carries the note', async () => {
    const user = userEvent.setup()
    await mount(makeTool())
    await user.click(screen.getByText(/add guidance/i))
    await user.type(screen.getByLabelText('Permission guidance message'), 'use rg instead')
    await user.click(screen.getByRole('button', { name: /provide guidance/i }))
    expect(lastPost()).toEqual([URL, {
      decision: 'deny', apply_suggestions: false, clarification_message: 'use rg instead'
    }])
  })

  it('Approve Only (with suggestions): allow without apply or selected_suggestions', async () => {
    const user = userEvent.setup()
    await mount(makeTool({ suggestions: SUGGESTIONS }))
    await user.click(screen.getByRole('button', { name: /^approve only$/i }))
    expect(lastPost()).toEqual([URL, { decision: 'allow', apply_suggestions: false }])
  })

  it('Approve & Apply with all suggestions: duplicates removed across suggestions, empty groups dropped', async () => {
    const user = userEvent.setup()
    await mount(makeTool({ suggestions: SUGGESTIONS }))
    await user.click(screen.getByRole('button', { name: /^approve & apply$/i }))
    expect(lastPost()).toEqual([URL, {
      decision: 'allow', apply_suggestions: true,
      selected_suggestions: [
        { type: 'addRules', behavior: 'allow', destination: 'session',
          rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }, { toolName: 'Read', ruleContent: '' }] },
        { type: 'addRules', behavior: 'allow', destination: 'session',
          rules: [{ toolName: 'Write', ruleContent: '/tmp/**' }] },
        { type: 'addDirectories', directories: ['/a', '/b'], destination: 'session' },
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' }
      ]
    }])
  })

  it('Approve & Apply with partly unchecked and an edited rule', async () => {
    const user = userEvent.setup()
    await mount(makeTool({ suggestions: SUGGESTIONS }))
    const boxes = screen.getAllByRole('checkbox')
    // order: sg0 rule0, sg0 rule1, sg1 rule0, sg1 rule1, dir /a, dir /b, setMode
    await user.click(boxes[1]) // uncheck Read
    await user.click(boxes[5]) // uncheck /b
    await user.click(boxes[6]) // uncheck setMode
    const inputs = screen.getAllByRole('textbox').filter(el => el.classList.contains('rule-input'))
    await user.clear(inputs[3])
    await user.type(inputs[3], 'Write(/var/**)')
    await user.click(screen.getByRole('button', { name: /^approve & apply \(4\/7\)$/i }))
    expect(lastPost()).toEqual([URL, {
      decision: 'allow', apply_suggestions: true,
      selected_suggestions: [
        { type: 'addRules', behavior: 'allow', destination: 'session',
          rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }] },
        { type: 'addRules', behavior: 'allow', destination: 'session',
          rules: [{ toolName: 'Write', ruleContent: '/var/**' }] },
        { type: 'addDirectories', directories: ['/a'], destination: 'session' }
      ]
    }])
  })

  it('Approve & Apply with everything unchecked degrades to a plain allow', async () => {
    const user = userEvent.setup()
    await mount(makeTool({ suggestions: [SUGGESTIONS[3]] }))
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: /^approve & apply \(0\/1\)$/i }))
    expect(lastPost()).toEqual([URL, { decision: 'allow', apply_suggestions: false }])
  })

  it('relay decision: relay_choice is forwarded, no suggestions', async () => {
    const user = userEvent.setup()
    await mount(makeTool({
      name: 'mcp__relay_slack__post',
      relayPrompt: { kind: 'ask_send', tool: 'post', action: 'send', channel_id: 'C0ASK00001',
        channel_label: '#ask-ch', policy: 'ask', text_preview: 'hi' }
    }))
    await user.click(screen.getByTestId('relay-allow-auto'))
    expect(lastPost()).toEqual([URL, {
      decision: 'allow', apply_suggestions: false, relay_choice: { policy: null, promote: true }
    }])
    apiMock.post.mockClear()
    await user.click(screen.getByTestId('relay-deny'))
    expect(lastPost()).toEqual([URL, { decision: 'deny', apply_suggestions: false }])
  })

  it('a rejected POST is swallowed (no throw, buttons re-enabled)', async () => {
    const user = userEvent.setup()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    apiMock.post.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))
    await mount(makeTool())
    await user.click(screen.getByRole('button', { name: /^approve$/i }))
    await new Promise(r => setTimeout(r, 0))
    expect(screen.getByRole('button', { name: /^approve$/i }).disabled).toBe(false)
    spy.mockRestore()
  })
})

describe('PermissionPrompt AskUserQuestion payloads (characterization, #2461 PR-0)', () => {
  const QUESTIONS = [
    { question: 'Pick one', header: 'A', options: [{ label: 'Red' }, { label: 'Blue' }] },
    { question: 'Pick many', header: 'B', multiSelect: true,
      options: [{ label: 'X' }, { label: 'Y' }, { label: 'Z' }] }
  ]
  const askTool = () => makeTool({ name: 'AskUserQuestion', input: { questions: QUESTIONS } })

  it('single option + multiSelect joined with ", "', async () => {
    const user = userEvent.setup()
    await mount(askTool())
    await user.click(screen.getByText('Blue'))
    await user.click(screen.getByText('X'))
    await user.click(screen.getByText('Z'))
    await user.click(screen.getByRole('button', { name: /submit answers/i }))
    expect(lastPost()).toEqual([URL, {
      decision: 'allow',
      updated_input: { questions: QUESTIONS, answers: { 'Pick one': 'Blue', 'Pick many': 'X, Z' } }
    }])
  })

  it('Other text for single and multiSelect (empty Other text filtered out of the join)', async () => {
    const user = userEvent.setup()
    await mount(askTool())
    const others = screen.getAllByLabelText('Other')
    await user.click(others[0])
    await user.type(screen.getByPlaceholderText('Enter your custom answer...'), 'my own')
    await user.click(screen.getByText('Y'))
    await user.click(others[1]) // Other checked but text empty -> blocked until typed
    expect(screen.getByRole('button', { name: /submit answers/i }).disabled).toBe(true)
    await user.type(screen.getAllByPlaceholderText('Enter your custom answer...')[1], 'zed')
    await user.click(screen.getByRole('button', { name: /submit answers/i }))
    expect(lastPost()[1].updated_input.answers).toEqual({ 'Pick one': 'my own', 'Pick many': 'Y, zed' })
  })

  it('Skip sends a plain deny', async () => {
    const user = userEvent.setup()
    await mount(askTool())
    await user.click(screen.getByRole('button', { name: /^skip$/i }))
    expect(lastPost()).toEqual([URL, { decision: 'deny', apply_suggestions: false }])
  })
})
