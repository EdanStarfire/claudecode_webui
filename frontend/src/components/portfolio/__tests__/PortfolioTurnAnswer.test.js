import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
vi.mock('@/components/common/MarkdownView.vue', () => ({
  default: { props: ['content'], template: '<div class="md-stub" data-testid="md-stub">{{ content }}</div>' },
}))

// Issue #2461 (Portfolio P12, PR-A): answering permissions and questions from the turn panel, through the real page.
// api.post is the ONLY outbound channel (mocked): nothing here can reach a real backend.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const H = 3600000
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: iso(Date.now() - H), ...extra })
const P = (id, name, session_ids = []) => ({ project_id: id, name, session_ids, order: 0 })
const T0 = Math.floor(Date.now() / 1000) - 10000

let turns // number -> turn
let latest
const turn = (n, extra = {}) => ({
  number: n, message_id: `m${n}`, status: 'done', started_at: T0 + n * 100, ended_at: T0 + n * 100 + 50, duration_s: 50, paused_s: 0,
  trigger: 'user', trigger_detail: null, ended_by: 'result', continued_in: null, segments: 1, unprompted_segments: 0,
  headline: { text: `Headline ${n}`, rule: 'short_message' }, final_message: { text: `Final message ${n}`, truncated: false, total_chars: 15 },
  pending_prompts: [], tool_calls: [], tool_calls_total: 0, tool_calls_truncated: false, links: [], resources: [], ...extra,
})
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (!url.includes('/turns')) return { server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] }
    const base = { history_id: 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') {
      return { ...base, turns: Array.from({ length: latest }, (_, i) => latest - i).map((n) => { const t = turns[n]; return { number: n, message_id: t.message_id, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in } }) }
    }
    const n = (params.before ?? latest + 1) - 1
    return { ...base, turns: turns[n] ? [turns[n]] : [] }
  })
}

let errorSpy
beforeEach(() => {
  localStorage.clear(); __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
  api.post.mockResolvedValue({}); api.put.mockResolvedValue({})
  latest = 4
  turns = { 1: turn(1), 2: turn(2), 3: turn(3), 4: turn(4) }
  installApi()
})
afterEach(() => { document.body.querySelectorAll('[data-testid="turn-panel-root"],.pf-menu').forEach((e) => e.remove()); expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore() })

const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const tid = (id, root = document) => q(`[data-testid="${id}"]`, root)
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const panel = () => tid('turn-panel')
const click = async (el, init = {}) => { await fireEvent.click(el, init); await flushPromises() }
const key = async (k, el = document.activeElement || document.body) => { await fireEvent.keyDown(el, { key: k }); await flushPromises() }

async function setup({ sessions, projects } = {}) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady(); await r.router.push('/portfolio')
  const pStore = useProjectStore(r.pinia); const sStore = useSessionStore(r.pinia); const ui = useUIStore(r.pinia)
  pStore.projects = new Map((projects ?? [P('p1', 'Alpha', ['a', 'b'])]).map((p) => [p.project_id, p]))
  sStore.sessions = new Map((sessions ?? [sess('a', { last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso((T0 + 250) * 1000) }), sess('b', { last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso(Date.now()) })]).map((s) => [s.session_id, s]))
  ui.setAppDataStatus('loaded')
  await flushPromises()
  // memory history can not be relied on for back(): it pops to wherever the shared test router started
  vi.spyOn(r.router, 'back').mockImplementation(() => { r.router.replace('/portfolio') })
  return { ...r, pStore, sStore, ui, turnsStore: usePortfolioTurnsStore(r.pinia) }
}
const settle = async () => { await vi.waitFor(() => expect(panel()).not.toBe(null)); await vi.waitFor(() => expect(tid('turn-panel').getAttribute('aria-busy')).toBe(null)); await flushPromises() }
const openRow = async (id = 'a') => { await click(row(id)); await settle() }


const FILES = ['PortfolioTurnAnswer.vue', 'PortfolioTurnQuestion.vue', 'PortfolioTurnPrompt.vue', '../../utils/portfolioAnswer.js']
const read = (f) => readFileSync(`${process.cwd()}/src/components/portfolio/${f}`, 'utf8')

const perm = (over = {}) => ({ kind: 'permission', request_id: 'p1', tool: 'Bash', input: { command: 'ls -la' }, suggestions: [], answerable: true, input_truncated: false, decision_reason: 'needs approval', ...over })
const waiting = (prompts) => turn(4, { status: 'waiting_on_you', ended_at: null, pending_prompts: prompts })
const SUG_RULES = { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }, { toolName: 'Read', ruleContent: '' }] }
const SUG_DIR = { type: 'addDirectories', directories: ['/srv/app'], destination: 'session' }
const sessions = (state = 'paused') => [sess('a', { state, last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso((T0 + 250) * 1000) }), sess('b')]
const postsTo = (suffix) => api.post.mock.calls.filter(([u]) => u.endsWith(suffix))
const permPosts = () => api.post.mock.calls.filter(([u]) => u.includes('/permission/'))
const turnGets = () => apiGet.mock.calls.filter(([u]) => u.includes('/turns')).length
async function openWaiting(prompts, { state = 'paused', extra } = {}) {
  turns[4] = waiting(prompts)
  const r = await setup({ sessions: sessions(state) })
  await openRow('a')
  return { ...r, extra }
}
const type = async (el, value) => { el.value = value; await fireEvent.input(el); await flushPromises() }

describe('permission answers', () => {
  it('Allow once posts exactly the allow payload; nothing is focused by default and no key answers', async () => {
    await openWaiting([perm()])
    const allow = tid('turn-allow-once')
    expect(document.activeElement).not.toBe(allow)
    expect(document.activeElement.closest('[data-testid="turn-answer"]')).toBe(null)
    await key('Enter')
    expect(permPosts()).toHaveLength(0)
    await click(allow)
    expect(permPosts()).toEqual([['/api/sessions/a/permission/p1', { decision: 'allow', apply_suggestions: false }]])
  })
  it('without suggestions only Allow once is offered', async () => {
    await openWaiting([perm()])
    expect(tid('turn-allow-once')).not.toBe(null)
    expect(tid('turn-allow-session')).toBe(null)
    expect(tid('turn-grant')).toBe(null)
  })
  it('Allow for this session: the listed grant IS the applied set (one function)', async () => {
    await openWaiting([perm({ suggestions: [SUG_RULES, SUG_RULES, SUG_DIR] })])
    const listed = qa('li', tid('turn-grant')).map((li) => li.textContent)
    expect(listed).toEqual(['Allow Bash(ls:*)', 'Allow Read', 'Add directory /srv/app'])
    await click(tid('turn-allow-session'))
    const [, body] = permPosts()[0]
    expect(body.decision).toBe('allow')
    expect(body.apply_suggestions).toBe(true)
    // independent derivation of what the payload applies
    const applied = body.selected_suggestions.flatMap((s) => (s.rules ? s.rules.map((r) => `Allow ${r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName}`) : s.directories.map((d) => `Add directory ${d}`)))
    expect(applied).toEqual(listed)
  })
  it('an unknown suggestion type hides the button and the list (never a partial list)', async () => {
    await openWaiting([perm({ suggestions: [SUG_RULES, { type: 'replaceRules', rules: [{ toolName: 'X' }] }] })])
    expect(tid('turn-allow-session')).toBe(null)
    expect(tid('turn-grant')).toBe(null)
    expect(tid('turn-allow-once')).not.toBe(null)
  })
  it('Deny sends the note as clarification_message; an empty note sends none', async () => {
    await openWaiting([perm()])
    await click(tid('turn-deny'))
    expect(permPosts()[0][1]).toEqual({ decision: 'deny', apply_suggestions: false })
  })
  it('Deny with a note', async () => {
    await openWaiting([perm()])
    await type(tid('turn-deny-note'), '  use rg instead  ')
    await click(tid('turn-deny'))
    expect(permPosts()[0][1]).toEqual({ decision: 'deny', apply_suggestions: false, clarification_message: 'use rg instead' })
  })
  it('input_truncated: no Allow buttons, Deny + note and the way into the session stay', async () => {
    await openWaiting([perm({ input: null, input_truncated: true, suggestions: [SUG_DIR] })])
    expect(tid('turn-allow-once')).toBe(null)
    expect(tid('turn-allow-session')).toBe(null)
    expect(tid('turn-answer').textContent).toContain('Input too large to review here')
    expect(tid('turn-deny')).not.toBe(null)
    expect(tid('turn-deny-note')).not.toBe(null)
    expect(tid('turn-answer-open')).not.toBe(null)
    await click(tid('turn-deny'))
    expect(permPosts()[0][1].decision).toBe('deny')
  })
  it('a 5000-line input is rendered in full and nothing clamps it', async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `echo line-${i}`).join('\n')
    await openWaiting([perm({ input: { command: lines } })])
    const pre = q('pre', tid('turn-prompt'))
    expect(pre.textContent.endsWith('echo line-4999')).toBe(true)
    expect(pre.textContent.split('\n')).toHaveLength(5000)
    expect(read('PortfolioTurnPrompt.vue')).not.toMatch(/line-clamp/)
  })
  it('single flight: a second click while the request is pending sends nothing', async () => {
    let release
    api.post.mockImplementation(() => new Promise((res) => { release = res }))
    await openWaiting([perm()])
    const allow = tid('turn-allow-once')
    await fireEvent.click(allow); await fireEvent.click(allow); await fireEvent.click(tid('turn-deny'))
    await flushPromises()
    expect(permPosts()).toHaveLength(1)
    expect(allow.disabled).toBe(true)
    expect(tid('turn-deny').disabled).toBe(true)
    release({}); await flushPromises()
  })
  it('after a successful single answer the row shows processing, the session is marked read and the panel stays open (#2484)', async () => {
    const r = await openWaiting([perm()])
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(tid('turn-answer-sent').textContent).toContain('Answer sent'))
    expect(tid('turn-answer')).toBe(null) // a permission answer leaves no read-only box (issue #2568)
    expect(panel()).not.toBe(null)
    expect(tid('turn-allow-once')).toBe(null)
    expect(tid('turn-prompt')).toBe(null)
    expect(document.activeElement).toBe(panel())
    const s = r.sStore.getSession('a')
    expect(s.is_processing).toBe(true)
    expect(s.state).toBe('active')
    expect(postsTo('/mark-read')).toHaveLength(1)
  })
  it.each([404, 409])('%i is "answered elsewhere": neutral text, no actions, one refetch', async (status) => {
    api.post.mockRejectedValue(Object.assign(new Error('gone'), { status }))
    await openWaiting([perm()])
    const before = turnGets()
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(turnGets()).toBeGreaterThan(before))
    expect(panel()).not.toBe(null)
    expect(errorSpy).not.toHaveBeenCalled()
    expect(tid('turn-answer-status')?.textContent ?? document.body.textContent).toContain('Answered elsewhere or no longer pending')
    expect(tid('turn-allow-once')).toBe(null)
    expect(tid('turn-deny')).toBe(null)
  })
  it('a 500 keeps the panel and the typed note, refetches before re-enabling, then allows a retry', async () => {
    api.post.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500, data: { detail: 'server exploded' } }))
    await openWaiting([perm()])
    await type(tid('turn-deny-note'), 'keep me')
    const before = turnGets()
    await click(tid('turn-deny'))
    await vi.waitFor(() => expect(tid('turn-answer').getAttribute('data-phase')).toBe('error'))
    expect(turnGets()).toBeGreaterThan(before)
    expect(tid('turn-answer').textContent).toContain('server exploded')
    expect(tid('turn-deny-note').value).toBe('keep me')
    expect(tid('turn-deny').disabled).toBe(false)
    await click(tid('turn-deny'))
    expect(permPosts()).toHaveLength(2)
    expect(permPosts()[1][1].clarification_message).toBe('keep me')
  })
  it('a 500 where the prompt vanished meanwhile reads as no longer pending', async () => {
    api.post.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
    await openWaiting([perm()])
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('Answered elsewhere or no longer pending'))
    expect(tid('turn-allow-once')).toBe(null)
  })
  it('answerable=false (the session restarted) shows the stale state with no actions', async () => {
    await openWaiting([perm({ answerable: false })])
    expect(tid('turn-answer').textContent).toContain('No longer waiting')
    expect(tid('turn-allow-once')).toBe(null)
    expect(tid('turn-deny')).toBe(null)
    expect(tid('turn-answer-open')).not.toBe(null)
  })
  it('a session that is not paused cannot be answered', async () => {
    await openWaiting([perm()], { state: 'active' })
    expect(tid('turn-allow-once')).toBe(null)
    expect(tid('turn-answer').textContent).toContain('No longer waiting')
  })
  it('the session stopping mid-answer reads as stopped', async () => {
    let fail
    api.post.mockImplementation(() => new Promise((_, rej) => { fail = rej }))
    const r = await openWaiting([perm()])
    await fireEvent.click(tid('turn-allow-once')); await flushPromises()
    r.sStore.updateSession('a', { state: 'terminated' })
    fail(Object.assign(new Error('x'), { status: 404 })); await flushPromises()
    await vi.waitFor(() => expect(document.body.textContent).toContain('Session stopped; the request was cancelled'))
  })
})

describe('after the last answer (#2484)', () => {
  it('the turn finishes live and the reply bar is usable (follow-up)', async () => {
    await openWaiting([perm()])
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(tid('turn-answer-sent').textContent).toContain('Answer sent'))
    expect(tid('turn-answer')).toBe(null) // a permission answer leaves no read-only box (issue #2568)
    await vi.waitFor(() => expect(tid('turn-reply-bar')).not.toBe(null))
    expect(tid('turn-reply').textContent).not.toContain('Answer the waiting request first') // harness has no live connection, so the bar itself stays disabled here
  })
})

describe('multiple prompts', () => {
  it('shows all in order, only the first is answerable; the next takes over and the panel stays open after the last', async () => {
    const r = await openWaiting([perm({ request_id: 'p1', input: { command: 'first' } }), perm({ request_id: 'p2', input: { command: 'second' } })])
    const blocks = qa('[data-testid="turn-prompt"]')
    expect(blocks).toHaveLength(2)
    expect(tid('turn-prompt-pos', blocks[0]).textContent).toContain('1 of 2')
    expect(tid('turn-allow-once', blocks[0])).not.toBe(null)
    expect(tid('turn-allow-once', blocks[1])).toBe(null)
    expect(blocks[1].textContent).toContain('Answer the earlier request first')
    turns[4] = waiting([perm({ request_id: 'p2', input: { command: 'second' } })])
    await click(tid('turn-allow-once', blocks[0]))
    await vi.waitFor(() => expect(permPosts()).toHaveLength(1))
    await vi.waitFor(() => expect(tid('turn-allow-once')).not.toBe(null))
    expect(panel()).not.toBe(null)
    expect(qa('[data-testid="turn-prompt"]')).toHaveLength(1)
    expect(document.activeElement).toBe(tid('turn-prompt-heading'))
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(permPosts()).toHaveLength(2))
    await vi.waitFor(() => expect(tid('turn-answer-sent').textContent).toContain('Answer sent'))
    expect(tid('turn-answer')).toBe(null) // a permission answer leaves no read-only box (issue #2568)
    expect(panel()).not.toBe(null)
    expect(permPosts().map(([u]) => u)).toEqual(['/api/sessions/a/permission/p1', '/api/sessions/a/permission/p2'])
    expect(r.sStore.getSession('a').is_processing).toBe(true)
  })
})

describe('relay prompts', () => {
  it('are read-only with an Answer in session link', async () => {
    const r = await openWaiting([{ kind: 'relay', request_id: 'r1', tool: 'mcp__relay_slack__post', relay_prompt: { text: 'Send to #ops?' }, answerable: true }])
    expect(tid('turn-prompt').textContent).toContain('Send to #ops?')
    expect(tid('turn-allow-once')).toBe(null)
    expect(tid('turn-deny')).toBe(null)
    await click(tid('turn-answer-in-session'))
    expect(r.router.currentRoute.value.name).toBe('session')
    expect(permPosts()).toHaveLength(0)
  })
})

describe('questions', () => {
  const QS = [{ question: 'Which strategy?', header: 'S', multiSelect: false, options: [{ label: 'Canary', description: 'slow' }, { label: 'Blue/green', description: 'fast' }] }]
  const ask = (qs = QS, over = {}) => ({
    kind: 'question', request_id: 'q1', tool: 'AskUserQuestion', answerable: true, input: { questions: qs },
    questions: qs.map((x) => ({ question: x.question, header: x.header, multi_select: !!x.multiSelect, options: x.options })), ...over,
  })
  it('issue #2710: one single-select question: an option click only marks it, Send answer sends once with the last choice', async () => {
    await openWaiting([ask()])
    expect(tid('turn-send-answer').disabled).toBe(true)
    await click(qa('[data-testid="turn-option"]')[0])
    expect(permPosts()).toHaveLength(0)
    expect(tid('turn-send-answer').disabled).toBe(false)
    await click(qa('[data-testid="turn-option"]')[1])
    expect(permPosts()).toHaveLength(0)
    const opts = qa('[data-testid="turn-option"]')
    expect(opts[0].getAttribute('aria-pressed')).toBe('false')
    expect(opts[1].getAttribute('aria-pressed')).toBe('true')
    await click(tid('turn-send-answer'))
    expect(permPosts()).toEqual([['/api/sessions/a/permission/q1', { decision: 'allow', updated_input: { questions: QS, answers: { 'Which strategy?': 'Blue/green' } } }]])
  })
  it('each option is listed once (the answer buttons replace the read-only list)', async () => {
    await openWaiting([ask()])
    expect(qa('[data-testid="turn-option"]')).toHaveLength(2)
    expect(qa('.pf-opts li')).toHaveLength(0)
    expect(tid('turn-prompt').textContent.split('Canary').length - 1).toBe(1)
  })
  it('own words are sent through Send answer and trimmed', async () => {
    await openWaiting([ask()])
    expect(tid('turn-send-answer').disabled).toBe(true)
    await type(tid('turn-own-words'), '  something else  ')
    expect(tid('turn-send-answer').disabled).toBe(false)
    await click(tid('turn-send-answer'))
    expect(permPosts()[0][1].updated_input.answers).toEqual({ 'Which strategy?': 'something else' })
  })
  it('multiSelect: options toggle, Other text joins, Send answer enables once answered', async () => {
    const MQ = [{ question: 'Pick', header: 'P', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }, { label: 'Z' }] }]
    await openWaiting([ask(MQ)])
    const opts = qa('[data-testid="turn-option"]')
    await click(opts[0]); await click(opts[2])
    expect(permPosts()).toHaveLength(0)
    expect(opts[0].getAttribute('aria-pressed')).toBe('true')
    await type(tid('turn-own-words'), 'zed')
    await click(tid('turn-send-answer'))
    expect(permPosts()[0][1].updated_input).toEqual({ questions: MQ, answers: { Pick: 'X, Z, zed' } })
  })
  it('issue #2483: a note is collapsed until opened; a note entered before choosing is sent with the answer', async () => {
    await openWaiting([ask()])
    expect(tid('turn-note')).toBe(null)
    await click(tid('turn-note-toggle'))
    await type(tid('turn-note'), '  but keep the old endpoint  ')
    expect(tid('turn-note').getAttribute('maxlength')).toBe('1000')
    await click(qa('[data-testid="turn-option"]')[1])
    expect(permPosts()).toHaveLength(0)
    await click(tid('turn-send-answer'))
    expect(permPosts()).toEqual([['/api/sessions/a/permission/q1', { decision: 'allow', updated_input: {
      questions: QS, answers: { 'Which strategy?': 'Blue/green' }, annotations: { 'Which strategy?': { notes: 'but keep the old endpoint' } } } }]])
  })
  it('issue #2710: a note entered after choosing is sent with the answer; a whitespace note sends no annotations', async () => {
    await openWaiting([ask()])
    await click(qa('[data-testid="turn-option"]')[1])
    await click(tid('turn-note-toggle'))
    await type(tid('turn-note'), ' later ')
    await click(tid('turn-send-answer'))
    expect(permPosts()[0][1].updated_input.annotations).toEqual({ 'Which strategy?': { notes: 'later' } })
  })
  it('issue #2710: own-words text is kept when an option is chosen and the option is the answer sent', async () => {
    await openWaiting([ask()])
    await type(tid('turn-own-words'), 'mine')
    await click(qa('[data-testid="turn-option"]')[0])
    expect(tid('turn-own-words').value).toBe('mine')
    await click(tid('turn-send-answer'))
    expect(permPosts()[0][1].updated_input.answers).toEqual({ 'Which strategy?': 'Canary' })
  })
  it('issue #2710: a whitespace note sends no annotations', async () => {
    await openWaiting([ask()])
    await click(tid('turn-note-toggle'))
    await type(tid('turn-note'), '   ')
    await click(qa('[data-testid="turn-option"]')[0])
    await click(tid('turn-send-answer'))
    expect(permPosts()[0][1].updated_input).toEqual({ questions: QS, answers: { 'Which strategy?': 'Canary' } })
  })
  it('issue #2483: notes work with multi-select and Other, each tied to its own question', async () => {
    const MQ = [
      { question: 'Pick', header: 'P', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
      { question: 'Why', header: 'W', multiSelect: false, options: [{ label: 'A' }] },
    ]
    await openWaiting([ask(MQ)])
    const toggles = qa('[data-testid="turn-note-toggle"]')
    await click(toggles[1])
    await type(tid('turn-note'), 'second only')
    await click(qa('[data-testid="turn-option"]')[0])
    await type(qa('[data-testid="turn-own-words"]')[1], 'mine')
    await click(tid('turn-send-answer'))
    expect(permPosts()[0][1].updated_input).toEqual({
      questions: MQ, answers: { Pick: 'X', Why: 'mine' }, annotations: { Why: { notes: 'second only' } } })
  })
  it('issue #2483: a failed send keeps the note; a successful one clears the draft', async () => {
    api.post.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
    await openWaiting([ask()])
    await click(tid('turn-note-toggle'))
    await type(tid('turn-note'), 'keep me')
    await click(qa('[data-testid="turn-option"]')[0])
    await click(tid('turn-send-answer'))
    await vi.waitFor(() => expect(tid('turn-question-answer').getAttribute('data-phase')).toBe('error'))
    expect(tid('turn-note').value).toBe('keep me')
    await click(tid('turn-send-answer'))
    expect(permPosts()).toHaveLength(2)
    expect(permPosts()[1][1].updated_input.annotations).toEqual({ 'Which strategy?': { notes: 'keep me' } })
    await vi.waitFor(() => expect(tid('turn-note')).toBe(null))
  })
  it('a question whose input is not available is not answerable here', async () => {
    await openWaiting([ask(QS, { input: null, input_truncated: true })])
    expect(tid('turn-option')).toBe(null)
    expect(tid('turn-answer-status').textContent).toContain('Open the session')
  })
})

describe('guards', () => {
  it('new answer files never read the permission mode (AC8)', () => {
    for (const f of FILES) expect(read(f)).not.toMatch(/permission_mode|permissionMode|bypass/i)
    expect(read('../../composables/usePortfolioTurnPanel.js')).not.toMatch(/permission_mode|permissionMode|bypass/i)
  })
  it('targets are at least 44 px and the answer pane is excluded from arrow stepping', async () => {
    await openWaiting([perm()])
    expect(read('PortfolioTurnAnswer.vue')).toMatch(/min-height: 44px/)
    expect(read('PortfolioTurnQuestion.vue')).toMatch(/min-height: 44px/)
    expect(tid('turn-answer').hasAttribute('data-no-step')).toBe(true)
  })
})

describe('answer block and reply bar never render together (#2461 PR-A + PR-B)', () => {
  it('a waiting turn shows no reply bar; a kept "answered elsewhere" block hides it too', async () => {
    api.post.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }))
    await openWaiting([perm()])
    expect(tid('turn-answer')).not.toBe(null)
    expect(tid('turn-reply')).toBe(null)
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('Answered elsewhere or no longer pending'))
    expect(tid('turn-reply')).toBe(null)
  })
})

describe('reading order and the Action needed pill (#2544)', () => {
  const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
  it('the body reads: question, the agent\'s latest message, then the prompt(s) at the end', async () => {
    turns[4] = turn(4, { status: 'waiting_on_you', ended_at: null, pending_prompts: [perm()], starting_message: { text: 'Please run it', source: 'user', sender: null, attachments: [] } })
    await setup({ sessions: sessions('paused') }); await openRow('a')
    const order = ['turn-start', 'turn-message', 'turn-prompt'].map((t) => tid(t))
    expect(order.every(Boolean)).toBe(true)
    expect(after(order[0], order[1])).toBe(true)
    expect(after(order[1], order[2])).toBe(true)
    // the prompt is the last block of the body, right above the reply bar slot
    const body = tid('turn-body')
    expect(body.lastElementChild.matches('[data-testid="turn-prompt"]')).toBe(true)
  })
  it('the pill shows only while the viewed turn is waiting on the owner, with the count', async () => {
    await openWaiting([perm({ request_id: 'p1' }), perm({ request_id: 'p2' })])
    const pill = tid('turn-action-needed')
    expect(pill.textContent).toContain('Action needed')
    expect(tid('turn-action-count').textContent).toBe('2')
    expect(pill.getAttribute('aria-label')).toContain('2 prompts')
    expect(tid('turn-action-live').textContent).toContain('Action needed')
  })
  it('one prompt: no count; a relay prompt counts too', async () => {
    await openWaiting([{ kind: 'relay', request_id: 'r1', tool: 'mcp__relay_slack__post', relay_prompt: { text: 'Send?' }, answerable: true }])
    expect(tid('turn-action-needed')).not.toBe(null)
    expect(tid('turn-action-count')).toBe(null)
  })
  it('a finished turn and a running turn have no pill', async () => {
    await setup({ sessions: sessions('active') }); await openRow('a')
    expect(tid('turn-action-needed')).toBe(null)
    expect(tid('turn-meta').textContent).toContain('Finished')
  })
  it('activating it focuses the prompt heading (never Allow) and scrolls only when the block is out of view', async () => {
    await openWaiting([perm()])
    const body = tid('turn-body')
    const block = tid('turn-prompt')
    const rect = (top, bottom) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON() {} })
    body.getBoundingClientRect = () => rect(100, 500)
    // visible: no scroll
    block.getBoundingClientRect = () => rect(300, 450)
    body.scrollTop = 0
    await click(tid('turn-action-needed'))
    expect(body.scrollTop).toBe(0)
    expect(document.activeElement).toBe(tid('turn-prompt-heading'))
    expect(document.activeElement).not.toBe(tid('turn-allow-once'))
    // below the fold: scrolled to the block start
    block.getBoundingClientRect = () => rect(900, 1100)
    await click(tid('turn-action-needed'))
    expect(body.scrollTop).toBe(900 - 100 - 8)
  })
  it('after the last answer the pill is gone and nothing jumps', async () => {
    await openWaiting([perm()])
    turns[4] = turn(4, { status: 'running', ended_at: null, pending_prompts: [] })
    await click(tid('turn-allow-once'))
    await vi.waitFor(() => expect(tid('turn-action-needed')).toBe(null))
    expect(panel()).not.toBe(null)
  })
})

// Issue #2568: the answered view of a question (optimistic after the submit, persisted after a refetch / reload / older turn)
describe('answered questions (#2568)', () => {
  const QS = [
    { question: 'Which strategy?', header: 'S', multiSelect: false, options: [{ label: 'Canary', description: 'slow' }, { label: 'Blue/green', description: 'fast' }] },
    { question: 'Which checks?', header: 'C', multiSelect: true, options: [{ label: 'Unit' }, { label: 'E2E' }] },
  ]
  const apiQs = QS.map((x) => ({ question: x.question, header: x.header, multi_select: !!x.multiSelect, options: x.options }))
  const ask = (over = {}) => ({ kind: 'question', request_id: 'q1', tool_use_id: 'tu1', requested_at: T0 + 420, tool: 'AskUserQuestion', answerable: true, input: { questions: QS }, questions: apiQs, ...over })
  const entry = (over = {}) => ({
    tool_use_id: 'tu1', asked_at: T0 + 420, answered_at: T0 + 430, outcome: 'answered', reason: null, questions: apiQs,
    answers: { 'Which strategy?': 'Blue/green', 'Which checks?': 'Unit, run it twice' }, answers_source: 'permission_response',
    annotations: { 'Which strategy?': { notes: 'speed matters' } }, result_text: null, ...over,
  })
  const finalAt = (ts) => ({ text: 'Final message 4', truncated: false, total_chars: 15, timestamp: ts })

  it('right after the submit the answered view replaces the question block, and the persisted entry renders identically', async () => {
    const r = await openWaiting([ask()])
    await click(qa('[data-testid="turn-option"]')[1])
    await click(qa('[data-testid="turn-note-toggle"]')[0])
    await type(tid('turn-note'), 'speed matters')
    await type(qa('[data-testid="turn-own-words"]')[1], 'run it twice')
    await click(qa('[data-testid="turn-option"]')[2]) // Unit
    turns[4] = turn(4, { status: 'running', ended_at: null, final_message: finalAt(T0 + 410), pending_prompts: [], answered_questions: [] })
    await click(tid('turn-send-answer'))
    await vi.waitFor(() => expect(tid('turn-answered')).not.toBe(null))
    expect(tid('turn-prompt')).toBe(null)
    expect(tid('turn-question-answer')).toBe(null)
    const optimistic = tid('turn-answered').outerHTML
    expect(tid('turn-answered').textContent).toContain('You answered')
    expect(qa('[data-testid="turn-answered-option"]').map((e) => e.querySelector('b').textContent)).toEqual(['Blue/green', 'Unit'])
    expect(tid('turn-answered').textContent).not.toContain('Canary')
    expect(tid('turn-answered-own').textContent).toContain('run it twice')
    expect(tid('turn-answered-note').textContent).toContain('speed matters')
    // the refetched turn now carries the persisted entry: same HTML, one block, no remount
    const before = tid('turn-answered')
    turns[4] = turn(4, { status: 'running', ended_at: null, final_message: finalAt(T0 + 410), pending_prompts: [], answered_questions: [entry()] })
    await r.turnsStore.refresh('a'); await flushPromises()
    expect(qa('[data-testid="turn-answered"]')).toHaveLength(1)
    expect(tid('turn-answered').outerHTML).toBe(optimistic)
    expect(tid('turn-answered')).toBe(before)
  })

  it('a reload (fresh panel, persisted entry only) shows the same view', async () => {
    turns[4] = turn(4, { final_message: finalAt(T0 + 410), answered_questions: [entry()] })
    await setup({ sessions: sessions('active') })
    await openRow('a')
    const html = tid('turn-answered').outerHTML
    expect(html).toContain('Blue/green')
    expect(tid('turn-answered-heading').textContent).toBe('You answered')
    expect(qa('[data-testid="turn-answered-option"]')).toHaveLength(2)
  })

  it('placement: asked before the final message renders above it, asked after renders after the tool list', async () => {
    turns[4] = turn(4, {
      final_message: finalAt(T0 + 425), tool_calls: [{ tool_use_id: 'tu1', name: 'AskUserQuestion', summary: 'Which?', status: 'completed' }], tool_calls_total: 1,
      answered_questions: [entry({ tool_use_id: 'tu1', asked_at: T0 + 420 }), entry({ tool_use_id: 'tu2', asked_at: T0 + 440, answers: { 'Which strategy?': 'Canary' }, annotations: null })],
    })
    await setup({ sessions: sessions('active') })
    await openRow('a')
    const body = tid('turn-body')
    const order = [...body.querySelectorAll('[data-testid="turn-start"],[data-testid="turn-answered"],[data-testid="turn-message"],[data-testid="turn-tools"]')].map((e) => e.getAttribute('data-testid'))
    expect(order.filter((x) => x !== 'turn-start')).toEqual(['turn-answered', 'turn-message', 'turn-tools', 'turn-answered'])
  })

  it('the AskUserQuestion tool-list entry has an answered chip that opens the same view', async () => {
    turns[4] = turn(4, {
      final_message: finalAt(T0 + 425), tool_calls: [{ tool_use_id: 'tu1', name: 'AskUserQuestion', summary: 'Which?', status: 'completed' }, { tool_use_id: 'r1', name: 'Read', summary: 'a.py', status: 'completed' }],
      tool_calls_total: 2, answered_questions: [entry()],
    })
    await setup({ sessions: sessions('active') })
    await openRow('a')
    await click(tid('turn-tools-toggle'))
    expect(qa('[data-testid="turn-tool-answered"]')).toHaveLength(1)
    expect(qa('[data-testid="turn-answered"]')).toHaveLength(1) // the one in reading order
    await click(tid('turn-tool-toggle'))
    expect(qa('[data-testid="turn-answered"]')).toHaveLength(2)
    expect(tid('turn-tool-toggle').getAttribute('aria-expanded')).toBe('true')
  })

  it('an older turn and a denied question show their view', async () => {
    turns[2] = turn(2, { answered_questions: [entry({ tool_use_id: 'old' })] })
    turns[3] = turn(3, { answered_questions: [entry({ tool_use_id: 'den', outcome: 'denied', reason: 'User denied permission', answers: null, answers_source: null, annotations: null })] })
    await setup({ sessions: sessions('active') })
    await openRow('a')
    expect(tid('turn-answered')).toBe(null)
    await click(tid('turn-older'))
    await vi.waitFor(() => expect(tid('turn-answered-heading')?.textContent).toBe('Not answered'))
    expect(tid('turn-answered-reason').textContent).toContain('User denied permission')
    await click(tid('turn-older'))
    await vi.waitFor(() => expect(tid('turn-answered-heading')?.textContent).toBe('You answered'))
  })

  it('a waiting question stays the interactive block; its `waiting` entry is not rendered as answered', async () => {
    await openWaiting([ask()])
    turns[4].answered_questions = [entry({ outcome: 'waiting', answers: null, annotations: null })]
    expect(tid('turn-question-answer')).not.toBe(null)
    expect(tid('turn-answered')).toBe(null)
  })
})
