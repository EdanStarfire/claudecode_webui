import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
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

// Issue #2461 (Portfolio P12, PR-B): the docked reply bar / composer through the real page.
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
  usePollingStore(r.pinia).uiState = 'connected' // the page's live transport
  await flushPromises()
  // memory history can not be relied on for back(): it pops to wherever the shared test router started
  vi.spyOn(r.router, 'back').mockImplementation(() => { r.router.replace('/portfolio') })
  return { ...r, pStore, sStore, ui, turnsStore: usePortfolioTurnsStore(r.pinia) }
}
const settle = async () => { await vi.waitFor(() => expect(panel()).not.toBe(null)); await vi.waitFor(() => expect(tid('turn-panel').getAttribute('aria-busy')).toBe(null)); await flushPromises() }
const openRow = async (id = 'a') => { await click(row(id)); await settle() }


const bar = () => tid('turn-reply-bar')
const input = () => tid('turn-reply-input')
const type = async (text) => { const el = input(); el.value = text; await fireEvent.input(el); await flushPromises() }
const posts = (suffix) => api.post.mock.calls.filter((c) => String(c[0]).endsWith(suffix))

describe('reply bar', () => {
  it('collapsed one-line bar; expanding focuses the textarea; × returns focus to the bar', async () => {
    await setup(); await openRow('a')
    expect(bar().textContent).toContain('Reply or steer a')
    expect(input()).toBe(null)
    await click(bar())
    expect(document.activeElement).toBe(input())
    expect(tid('turn-reply-send').textContent.trim()).toBe('Send')
    await click(tid('turn-reply-collapse'))
    expect(input()).toBe(null)
    expect(document.activeElement).toBe(bar())
  })
  it('#2583 desktop: Shift+Enter and composing Enter never send; Enter sends, marks read, patches the row and stays open (#2484)', async () => {
    const r = await setup(); await openRow('a')
    await click(bar()); await type('hello there')
    await fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true }); await flushPromises()
    await fireEvent.keyDown(input(), { key: 'Enter', isComposing: true }); await flushPromises()
    await fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 }); await flushPromises()
    expect(posts('/messages')).toHaveLength(0)
    await fireEvent.keyDown(input(), { key: 'Enter' }); await flushPromises()
    expect(posts('/messages')).toEqual([['/api/sessions/a/messages', { message: 'hello there' }]])
    expect(posts('/mark-read')).toHaveLength(1)
    expect(r.sStore.getSession('a').is_processing).toBe(true)
    expect(panel()).not.toBe(null)
    expect(input()).toBe(null)
    expect(document.activeElement).toBe(bar())
  })
  it('#2583 empty Enter is a no-op; phone width: Enter never sends, Ctrl+Enter still does', async () => {
    const r = await setup(); await openRow('a')
    await click(bar())
    await fireEvent.keyDown(input(), { key: 'Enter' }); await flushPromises()
    expect(posts('/messages')).toHaveLength(0)
    r.ui.windowWidth = 500
    await type('phone text'); await flushPromises()
    expect(input().getAttribute('aria-keyshortcuts')).not.toMatch(/(^|\s)Enter(\s|$)/)
    await fireEvent.keyDown(input(), { key: 'Enter' }); await flushPromises()
    expect(posts('/messages')).toHaveLength(0)
    await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true }); await flushPromises()
    expect(posts('/messages')).toHaveLength(1)
  })
  it('#2520: the draft is the session message text, shows a Draft badge on the collapsed bar and survives Esc / another session (T1, T2, T6)', async () => {
    const r = await setup(); await openRow('a')
    await click(bar()); await type('first thought')
    expect(r.sStore.getInput('a')).toBe('first thought')
    await click(tid('turn-reply-collapse'))
    expect(tid('turn-reply-draft').textContent).toBe('Draft')
    expect(bar().textContent).toContain('first thought')
    await key('Escape') // closes the panel
    expect(panel()).toBe(null)
    expect(r.sStore.getInput('a')).toBe('first thought')
    r.sStore.setInput('a', 'edited in the session')
    await openRow('b')
    expect(tid('turn-reply-draft')).toBe(null) // no leakage into b
    await key('Escape')
    await openRow('a')
    expect(bar().textContent).toContain('edited in the session')
    await click(bar())
    expect(input().value).toBe('edited in the session')
    await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true }); await flushPromises()
    expect(r.sStore.getInput('a')).toBe('') // sent: cleared everywhere
  })
  it('busy session shows "Send now" and "Send when idle" with the one-sentence help (#2521)', async () => {
    await setup({ sessions: [sess('a', { is_processing: true, last_completion_at: iso((T0 + 450) * 1000) })] }); await openRow('a')
    await click(bar())
    expect(tid('turn-reply-send').textContent.trim()).toBe('Send now')
    expect(tid('turn-reply-later').textContent.trim()).toBe('Send when idle')
    expect(tid('turn-reply-later').getAttribute('title')).toContain('Ctrl/Cmd+Alt+Enter')
    expect(tid('turn-reply-hint').textContent).toContain('does not interrupt')
    expect(tid('turn-reply-hint').textContent).toContain('Send now')
    expect(input().getAttribute('aria-describedby')).toContain('pf-reply-hint')
  })
  it('409 shows "Session is not active" and keeps the draft, panel and composer', async () => {
    await setup(); await openRow('a')
    api.post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 409, data: { detail: 'Session is not active' } }))
    await click(bar()); await type('keep this')
    await click(tid('turn-reply-send'))
    expect(tid('turn-reply-error').textContent).toContain('Session is not active')
    expect(input().value).toBe('keep this')
    expect(panel()).not.toBe(null)
    expect(posts('/mark-read')).toHaveLength(0)
  })
  it('a server error shows inline and the retry sends once more', async () => {
    await setup(); await openRow('a')
    api.post.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500, data: { detail: 'boom' } }))
    await click(bar()); await type('x'); await click(tid('turn-reply-send'))
    expect(tid('turn-reply-error').textContent).toContain('boom')
    await click(tid('turn-reply-send'))
    expect(posts('/messages')).toHaveLength(2)
    expect(panel()).not.toBe(null)
  })
  it('errored session: disabled bar with the explanation and Open session (no auto-start)', async () => {
    const r = await setup({ sessions: [sess('a', { state: 'error', last_completion_at: iso((T0 + 450) * 1000) })] }); await openRow('a')
    expect(bar().disabled).toBe(true)
    expect(bar().textContent).toContain('a is stopped')
    await click(tid('turn-reply-open'))
    expect(r.router.currentRoute.value.name).toBe('session')
    expect(posts('/start')).toHaveLength(0)
  })
  it('starting session: disabled, no Open session', async () => {
    await setup({ sessions: [sess('a', { state: 'starting', last_completion_at: iso((T0 + 450) * 1000) })] }); await openRow('a')
    expect(bar().disabled).toBe(true)
    expect(tid('turn-reply-open')).toBe(null)
  })
  it('Esc: collapses the composer first, then closes the panel; the draft survives the collapse', async () => {
    await setup(); await openRow('a')
    await click(bar()); await type('draft')
    await key('Escape', input())
    expect(input()).toBe(null)
    expect(panel()).not.toBe(null)
    expect(document.activeElement).toBe(bar())
    await click(bar())
    expect(input().value).toBe('draft')
    await key('Escape', input()); await key('Escape')
    expect(panel()).toBe(null)
  })
  it('a waiting latest turn shows no reply bar', async () => {
    turns[4] = turn(4, { status: 'waiting_on_you', final_message: null, pending_prompts: [{ request_id: 'r1', tool: 'Bash', input: { command: 'ls' }, answerable: true }] })
    await setup({ sessions: [sess('a', { state: 'paused' })] }); await openRow('a')
    expect(tid('turn-reply')).toBe(null)
  })
  it('older turns show no reply bar', async () => {
    const r = await setup(); await r.router.push('/portfolio?panel=a&turn=2'); await settle()
    expect(tid('turn-reply')).toBe(null)
  })
})

describe('pending indication and follow (issue #2510)', () => {
  const sendText = async (text) => { await click(bar()); await type(text); await click(tid('turn-reply-send')) }
  it('an idle send shows "waiting for the session to start the turn" on the bar; no pending without a send', async () => {
    await setup(); await openRow('a')
    expect(tid('turn-reply-pending')).toBe(null)
    await sendText('go')
    expect(tid('turn-reply-pending').textContent).toContain('Message sent, waiting for the session to start the turn')
    expect(tid('turn-reply-pending').getAttribute('role')).toBe('status')
    expect(tid('turn-reply-pending').getAttribute('data-queued')).toBe('false')
  })
  it('a send to a busy session is labelled sent now', async () => {
    await setup({ sessions: [sess('a', { is_processing: true, last_completion_at: iso((T0 + 450) * 1000) })] }); await openRow('a')
    await sendText('later')
    expect(tid('turn-reply-pending').textContent).toContain('sent now')
    expect(tid('turn-reply-pending').getAttribute('data-queued')).toBe('true')
  })
  it('a failed send shows no pending indication', async () => {
    await setup(); await openRow('a')
    api.post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 500, data: { detail: 'boom' } }))
    await sendText('nope')
    expect(tid('turn-reply-pending')).toBe(null)
    expect(tid('turn-reply-error')).not.toBe(null)
  })
  it('moves to the new user turn when it appears and clears the indication', async () => {
    await setup(); await openRow('a')
    await sendText('go')
    latest = 5; turns[5] = turn(5, { status: 'running', ended_at: null, final_message: null, headline: { text: 'Headline 5', rule: 'short_message' } })
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 5 of 5'), { timeout: 8000 })
    expect(tid('turn-reply-pending')).toBe(null)
    expect(tid('turn-newer').dataset.attention).toBeUndefined()
  }, 12000)
  it('an unrelated (comm) turn shows the notice and does not move', async () => {
    await setup(); await openRow('a')
    await sendText('go')
    latest = 5; turns[5] = turn(5, { trigger: 'comm' })
    await vi.waitFor(() => expect(tid('turn-newer').dataset.attention).toBe('true'), { timeout: 8000 })
    expect(tid('turn-meta').textContent).toContain('Turn 4 of 5')
  }, 12000)
})

// ---- Issue #2521: "Send when idle" -------------------------------------------------------------------------------
describe('Send when idle (issue #2521)', () => {
  const busy = (extra = {}) => sess('a', { is_processing: true, last_completion_at: iso((T0 + 450) * 1000), ...extra })
  const later = () => tid('turn-reply-later')
  const queueMock = (items = [], pending = items.length) => api.get.mockImplementation(async (url) => (String(url).includes('/queue') ? { items, total: items.length, pending_count: pending, has_more: false } : { stopped_session_ids: [], processing_session_ids: [] }))
  const ask = async (text) => { await click(bar()); await type(text) }

  it('queues through queue-message with reset_session false (never /messages), clears the draft, keeps the panel and the chip appears', async () => {
    await setup({ sessions: [busy()] }); await openRow('a')
    api.post.mockImplementation(async (url) => (String(url).endsWith('/queue-message') ? { queue_id: 'q1', position: 1, item: { queue_id: 'q1', status: 'pending', content: 'x' } } : {}))
    await ask('run the tests after')
    queueMock([{ queue_id: 'q1', status: 'pending', content: 'run the tests after' }])
    await click(later())
    expect(posts('/queue-message')).toEqual([['/api/sessions/a/queue-message', { content: 'run the tests after', reset_session: false }]])
    expect(posts('/messages')).toHaveLength(0)
    expect(panel()).not.toBe(null)
    expect(input()).toBe(null)
    expect(document.activeElement).toBe(bar())
    expect(tid('turn-reply-pending')).toBe(null) // #2510: no 30 s follow wait for a delayed message
    expect(tid('turn-reply-waiting')?.textContent).toContain('Queued: sends when the session is idle') // #2613: followed by queue id
    await vi.waitFor(() => expect(tid('turn-reply-queued')?.textContent.trim()).toBe('1 queued'))
    await click(bar()); expect(input().value).toBe('')
  })
  it('Ctrl+Enter stays immediate, Ctrl+Alt+Enter queues', async () => {
    await setup({ sessions: [busy()] }); await openRow('a')
    await ask('steer'); await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true }); await flushPromises()
    expect(posts('/messages')).toHaveLength(1); expect(posts('/queue-message')).toHaveLength(0)
    await ask('later'); await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true, altKey: true }); await flushPromises()
    expect(posts('/queue-message')).toHaveLength(1); expect(posts('/messages')).toHaveLength(1)
  })
  it('#2583 processing session: Enter does the primary action (Send now), not the queue', async () => {
    await setup({ sessions: [busy()] }); await openRow('a')
    await ask('steer'); await fireEvent.keyDown(input(), { key: 'Enter' }); await flushPromises()
    expect(posts('/messages')).toHaveLength(1); expect(posts('/queue-message')).toHaveLength(0)
  })
  it('failure keeps the draft and shows the error inline', async () => {
    const spy = errorSpy
    await setup({ sessions: [busy()] }); await openRow('a')
    api.post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 400, data: { detail: 'Queue full' } }))
    await ask('keep this'); await click(later())
    expect(tid('turn-reply-error').textContent).toContain('Queue full')
    expect(input().value).toBe('keep this')
    expect(tid('turn-reply-queued')).toBe(null)
    spy.mockClear() // the queue store logs the failed enqueue
  })
  it('stopped session: only "Send when idle" (primary), Ctrl+Enter queues, nothing is started from here', async () => {
    await setup({ sessions: [sess('a', { state: 'terminated', last_completion_at: iso((T0 + 450) * 1000) })] }); await openRow('a')
    expect(bar().disabled).toBe(false)
    expect(bar().textContent).toContain('Queue a message for a (stopped)')
    await click(bar())
    expect(tid('turn-reply-send')).toBe(null)
    expect(later().textContent.trim()).toBe('Send when idle')
    expect(tid('turn-reply-hint').textContent).toContain('starts the session')
    await type('hi'); await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true }); await flushPromises()
    expect(posts('/queue-message')).toHaveLength(1)
    expect(posts('/start')).toHaveLength(0); expect(posts('/messages')).toHaveLength(0)
  })
  it('idle session keeps the single Send (no delayed action, no help line)', async () => {
    await setup(); await openRow('a'); await click(bar())
    expect(later()).toBe(null); expect(tid('turn-reply-hint').textContent.trim()).toBe('Enter to send, Shift+Enter for a new line.')
  })
  it('the "N queued" chip links to the session with the Queue panel expanded; paused queue is labelled', async () => {
    queueMock([{ queue_id: 'q1', status: 'pending', content: 'a' }, { queue_id: 'q2', status: 'pending', content: 'b' }])
    const r = await setup({ sessions: [busy()] })
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-reply-queued')?.textContent.trim()).toBe('2 queued'))
    expect(tid('turn-reply-queued').getAttribute('aria-label')).toContain("Queue panel")
    r.ui.rightSidebarPanels.queue.expanded = false
    await click(tid('turn-reply-queued'))
    expect(r.router.currentRoute.value.name).toBe('session')
    expect(r.ui.rightSidebarPanels.queue.expanded).toBe(true)
  })
  it('a paused queue shows "(paused)" on the chip', async () => {
    queueMock([{ queue_id: 'q1', status: 'pending', content: 'a' }])
    const { useQueueStore } = await import('@/stores/queue')
    const r = await setup({ sessions: [busy()] })
    useQueueStore(r.pinia).updatePauseState('a', true)
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-reply-queued')?.textContent.trim()).toBe('1 queued (paused)'))
  })
})
