import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import ResourceFullView from '@/components/common/ResourceFullView.vue'
import { useResourceStore } from '@/stores/resource'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
vi.mock('@/components/common/MarkdownView.vue', () => ({
  default: { props: ['content'], template: '<div class="md-stub" data-testid="md-stub">{{ content }}</div>' },
}))

// Issue #2460 (Portfolio P11): the read-only turn panel through the real page.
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
    if (url.endsWith('/links')) return { links: [] }
    if (url.endsWith('/resources')) { const rs = Object.values(turns).flatMap((t) => t.resources || []); return { resources: rs, total: rs.length, has_more: false } }
    if (!url.includes('/turns')) return { server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] }
    const base = { history_id: 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') {
      return { ...base, turns: Array.from({ length: latest }, (_, i) => latest - i).map((n) => { const t = turns[n]; return { number: n, message_id: t.message_id, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in, pending_kinds: (t.pending_prompts || []).map((x) => x.kind) } }) }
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

async function setup({ sessions, projects, withViewer = false } = {}) {
  const r = renderWithStores(withViewer ? { components: { ResourceFullView }, template: '<router-view /><ResourceFullView />' } : { template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady(); await r.router.push('/portfolio')
  const pStore = useProjectStore(r.pinia); const sStore = useSessionStore(r.pinia); const ui = useUIStore(r.pinia)
  pStore.projects = new Map((projects ?? [P('p1', 'Alpha', ['a', 'b'])]).map((p) => [p.project_id, p]))
  sStore.sessions = new Map((sessions ?? [sess('a', { last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso((T0 + 250) * 1000), finished_turn_count: 2, read_up_to: 1 }), sess('b', { last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso(Date.now()), finished_turn_count: 1, read_up_to: 1 })]).map((s) => [s.session_id, s]))
  ui.setAppDataStatus('loaded')
  await flushPromises()
  // memory history can not be relied on for back(): it pops to wherever the shared test router started
  vi.spyOn(r.router, 'back').mockImplementation(() => { r.router.replace('/portfolio') })
  return { ...r, pStore, sStore, ui, turnsStore: usePortfolioTurnsStore(r.pinia) }
}
const settle = async () => { await vi.waitFor(() => expect(panel()).not.toBe(null)); await vi.waitFor(() => expect(tid('turn-panel').getAttribute('aria-busy')).toBe(null)); await flushPromises() }
const openRow = async (id = 'a') => { await click(row(id)); await settle() }

describe('open / close', () => {
  it('a row click opens the dialog on the latest turn and highlights the row; Esc closes and returns focus', async () => {
    const r = await setup()
    await openRow('a')
    expect(panel().getAttribute('role')).toBe('dialog')
    expect(panel().getAttribute('aria-modal')).toBe('true')
    expect(tid('turn-name').textContent).toBe('a')
    expect(tid('turn-meta').textContent).toContain('Turn 4 of 4 (latest)')
    expect(tid('md-stub').textContent).toBe('Final message 4')
    expect(row('a').getAttribute('data-turn-open')).toBe('true')
    expect(r.router.currentRoute.value.query.panel).toBe('a')
    expect(r.router.currentRoute.value.query.turn).toBeUndefined()
    await key('Escape')
    expect(panel()).toBe(null)
    expect(row('a').getAttribute('data-turn-open')).toBe(null)
  })
  it('the row menu Show last turn opens it; focus returns to the actions button', async () => {
    await setup()
    const btn = tid('portfolio-menu-button', row('a'))
    await click(btn)
    await click(tid('portfolio-menu-item-show-turn'))
    await settle()
    await click(tid('turn-close'))
    expect(panel()).toBe(null)
    expect(document.activeElement).toBe(btn)
  })
  it('select mode: a row click toggles and does not open; chevron / checkbox / menu button never open', async () => {
    await setup()
    await click(tid('portfolio-menu-button', row('a')))
    await click(tid('portfolio-menu-item-select'))
    await click(row('b'))
    expect(panel()).toBe(null)
    expect(row('b').getAttribute('data-selected')).toBe('true')
    await click(tid('portfolio-row-check', row('b')))
    expect(panel()).toBe(null)
  })
  it('the backdrop closes only after a press on it', async () => {
    await setup(); await openRow('a')
    await click(tid('turn-scrim'))
    expect(panel()).not.toBe(null)
    await fireEvent.pointerDown(tid('turn-scrim')); await click(tid('turn-scrim'))
    expect(panel()).toBe(null)
  })
  it('opens from ?panel=<id>&turn=2 and a bad id drops the params', async () => {
    const r = await setup()
    await r.router.push('/portfolio?panel=a&turn=2'); await settle()
    expect(tid('turn-meta').textContent).toContain('Turn 2 of 4')
    await r.router.push('/portfolio?panel=nope'); await flushPromises()
    expect(panel()).toBe(null)
    expect(r.router.currentRoute.value.query.panel).toBeUndefined()
  })
})

describe('content', () => {
  it('stepping with ‹ › and arrow keys; bounds disable the buttons; URL carries turn only off-latest', async () => {
    const r = await setup(); await openRow('a')
    expect(tid('turn-newer').disabled).toBe(true)
    await click(tid('turn-older')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 3 of 4')
    expect(r.router.currentRoute.value.query.turn).toBe('3')
    await key('ArrowLeft', panel()); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 2 of 4')
    await key('ArrowRight', panel()); await key('ArrowRight', panel()); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('(latest)')
    expect(r.router.currentRoute.value.query.turn).toBeUndefined()
  })
  it('Since you last looked is oldest first with the viewed turn highlighted', async () => {
    await setup(); await openRow('a')
    const items = qa('[data-turn]', tid('turn-since')).map((b) => b.getAttribute('data-turn'))
    expect(items).toEqual(['3', '4'])
    expect(tid('turn-since').textContent).toContain('2 new · oldest first')
    expect(q('[aria-current="true"]', tid('turn-since')).getAttribute('data-turn')).toBe('4')
  })
  it('up to date lists the last three, oldest first', async () => {
    await setup(); await openRow('b')
    expect(tid('turn-since').textContent).toContain('up to date')
  })
  it('Since label says Waiting on you with the prompt count instead of up to date (#2545)', async () => {
    turns[4] = turn(4, { status: 'waiting_on_you', ended_at: null, pending_prompts: [{ kind: 'permission', tool: 'Bash', input: { command: 'ls' } }] })
    await setup(); await openRow('b')
    const since = tid('turn-since')
    expect(since.textContent).toContain('Waiting on you · 1 prompt · recent turns, oldest first')
    expect(since.textContent).not.toContain('up to date')
    const marker = q('[data-testid="turn-since-waiting"]', since)
    expect(marker.closest('[data-turn]').getAttribute('data-turn')).toBe('4')
    expect(q('[data-shape="half"]', marker)).toBeTruthy()
  })
  it('Since label says Nothing new yet while the latest turn runs (#2545)', async () => {
    turns[4] = turn(4, { status: 'running', ended_at: null, duration_s: null })
    await setup(); await openRow('b')
    expect(tid('turn-since').textContent).toContain('Nothing new yet')
    expect(tid('turn-since').textContent).not.toContain('up to date')
  })
  it('waiting turn without an answerable prompt stays read-only: full command, no answer inputs, no mark read', async () => {
    turns[4] = turn(4, { status: 'waiting_on_you', ended_at: null, final_message: { text: 'I need to run it', truncated: false, total_chars: 16 },
      pending_prompts: [{ kind: 'permission', tool: 'Bash', input: { command: 'cd /srv && ./migrate.sh --apply' }, decision_reason: 'needs prod' }] })
    await setup(); await openRow('a')
    const p = tid('turn-prompt')
    expect(p.textContent).toContain('cd /srv && ./migrate.sh --apply')
    // #2461: a prompt the backend did not mark answerable offers no answer inputs, only the way into the session
    expect(qa('input,textarea,select,[data-testid="turn-allow-once"],[data-testid="turn-deny"]', p)).toHaveLength(0)
    expect(tid('turn-mark-read')).toBe(null)
    expect(tid('turn-message').textContent).toContain('Latest message')
  })
  it('Latest message is capped at 300 characters with Show more and a counts line', async () => {
    const long = 'word '.repeat(120)
    turns[4] = turn(4, { status: 'running', ended_at: null, duration_s: null, final_message: { text: long, truncated: false, total_chars: long.length }, tool_calls_total: 7, tool_calls: [{ name: 'Read', summary: 'a' }] })
    await setup(); await openRow('a')
    expect(tid('turn-latest-text').textContent.length).toBeLessThanOrEqual(301)
    expect(tid('turn-counts').textContent).toContain('7 tool calls · Read')
    await click(tid('turn-show-more'))
    expect(tid('turn-latest-text').textContent).toBe(long)
  })
  it('continued and interrupted wording', async () => {
    turns[3] = turn(3, { status: 'continued', continued_in: 4, ended_by: 'next_turn', ended_at: null })
    turns[4] = turn(4, { status: 'interrupted', ended_by: 'boundary', unprompted_segments: 2 })
    await setup(); await openRow('a')
    expect(tid('turn-banner').textContent).toContain('Interrupted: the process restarted')
    expect(tid('turn-notes').textContent).toContain('Continued from')
    expect(tid('turn-notes').textContent).toContain('turn 3 ›')
    expect(tid('turn-notes').textContent).not.toContain('Go to turn')
    expect(tid('turn-notes').textContent).toContain('Includes 2 follow-up runs (turn 3 was continued into this turn)')
    await click(tid('turn-older')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-message').textContent).toContain('Last message before the new message arrived')
    expect(tid('turn-notes').textContent).toContain('Continued in')
    expect(tid('turn-notes').textContent).toContain('turn 4 ›')
  })
  it('resources: Download link, Add to chat writes the attachment cache and toasts', async () => {
    turns[4] = turn(4, { resources: [{ resource_id: 'r1', title: 'Report', original_name: 'report.md', format: 'md', mime_type: 'text/markdown', size_bytes: 10, marker: 'new', version_number: 1, version_count: 1, download_url: '/x' }] })
    const r = await setup(); await openRow('a')
    expect(tid('row-download').getAttribute('href')).toContain('/api/sessions/a/resources/r1/download')
    await click(tid('row-add'))
    expect(r.sStore.getAttachments('a')).toHaveLength(1)
    expect(r.sStore.getAttachments('a')[0]).toMatchObject({ resourceId: 'r1', name: 'report.md' })
    await click(tid('row-add'))
    expect(r.sStore.getAttachments('a')).toHaveLength(1)
    expect(qa('[data-testid="portfolio-toast"]').map((t) => t.textContent).join(' ')).toContain('Added report.md to a')
  })
  it('Open (#2486/#2593): every row opens the viewer pinned to the shown version; Esc closes viewer, then panel; focus returns', async () => {
    const res = (id, name, marker, extra = {}) => ({ resource_id: id, title: name, original_name: name, format: name.split('.').pop(), size_bytes: 10, marker, version_number: 1, version_count: 2, download_url: '/x', ...extra })
    turns[4] = turn(4, { resources: [res('r1', 'old.md', 'v1'), res('r2', 'data.bin', 'new'), res('r3', 'pic.png', 'new', { mime_type: 'image/png' })] })
    api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
    const r = await setup({ withViewer: true }); await openRow('a')
    const rs = useResourceStore(r.pinia)
    vi.spyOn(rs, 'fetchTextContent').mockResolvedValue('# text')
    const btns = qa('[data-testid="row-open"]')
    expect(btns).toHaveLength(3)
    expect(btns[0].getAttribute('aria-label')).toBe('Open old.md in full view')
    expect(qa('[data-testid="turn-res-preview"]')).toHaveLength(0)
    btns[0].focus()
    await click(btns[0])
    expect(rs.fullViewOpen).toBe(true)
    expect(rs.currentFullViewResource.resource_id).toBe('r1')
    expect(rs.currentFullViewResource.marker).toBe('v1')
    expect(tid('resource-fullview')).not.toBe(null)
    expect(panel()).not.toBe(null)
    expect(r.router.currentRoute.value.query.panel).toBe('a')
    await key('Escape')
    expect(rs.fullViewOpen).toBe(false)
    expect(tid('resource-fullview')).toBe(null)
    expect(panel()).not.toBe(null)
    expect(document.activeElement).toBe(btns[0])
    await key('Escape')
    expect(panel()).toBe(null)
  })
  it('Open session at the start of this turn goes to the session route with ?msg=', async () => {
    const r = await setup(); await openRow('a')
    await click(tid('turn-open-session'))
    expect(r.router.currentRoute.value.name).toBe('session')
    expect(r.router.currentRoute.value.query.msg).toBe('m4')
  })
  it('Mark read is an icon button and calls the store on an older unread session', async () => {
    const r = await setup(); await openRow('a')
    await click(tid('turn-older')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    r.sStore.markRead = vi.fn().mockResolvedValue()
    expect(tid('turn-mark-read').getAttribute('aria-label')).toBe('Mark read')
    await click(tid('turn-mark-read'))
    expect(r.sStore.markRead).toHaveBeenCalledWith('a')
  })
  it('there is no footer, reply box or stub control', async () => {
    await setup(); await openRow('a')
    expect(qa('textarea,input[type="text"]', panel())).toHaveLength(0)
    expect(panel().querySelector('footer')).toBe(null)
  })
})

describe('states', () => {
  it('loading skeleton, then error with Retry, empty and unsupported', async () => {
    const releases = []
    apiGet.mockImplementation((url) => (url.includes('/turns') ? new Promise((res) => { releases.push(res) }) : Promise.resolve({ sessions: [] })))
    await setup(); await click(row('a')); await vi.waitFor(() => expect(panel()).not.toBe(null))
    expect(panel().getAttribute('aria-busy')).toBe('true')
    releases.forEach((res) => res({ history_id: 'h', total_turns: 0, latest_turn: 0, turns: [] }))
    await flushPromises(); await flushPromises()
    expect(tid('turn-empty').textContent).toContain('No turns yet')
    await click(tid('turn-close'))
    installApi()
    apiGet.mockImplementation(async (url) => { if (url.includes('/turns')) throw Object.assign(new Error('boom'), { status: 500 }); return { sessions: [] } })
    await openRow('b')
    expect(tid('turn-error').textContent).toContain('boom')
    installApi()
    await click(tid('turn-retry')); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 4 of 4')
  })
  it('a new turn while open does not move the view and signals on the Next button (issue #2585)', async () => {
    const r = await setup(); await openRow('a')
    expect(tid('turn-newer').dataset.attention).toBeUndefined()
    expect(tid('turn-newer').getAttribute('aria-label')).toBe('Next turn (newer)')
    latest = 5; turns[5] = turn(5)
    r.sStore.sessions.set('a', { ...r.sStore.sessions.get('a'), last_completion_at: iso(Date.now()), finished_turn_count: 3, latest_message: 'x' })
    await new Promise((res) => setTimeout(res, 1000)); await flushPromises(); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 4 of 5')
    expect(tid('turn-new')).toBe(null)
    expect(tid('turn-newer').dataset.attention).toBe('true')
    expect(tid('turn-newer').title).toContain('1 newer turn available (turn 5)')
    expect(tid('turn-newer').title).toContain('Shift+click or End')
    expect(tid('turn-newer').getAttribute('aria-label')).toBe('Next turn (newer): 1 newer turn available (turn 5)')
    expect(tid('turn-new-live').textContent).toBe('1 newer turn available (turn 5)')
    await click(tid('turn-newer')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 5 of 5')
    expect(tid('turn-newer').dataset.attention).toBeUndefined()
    expect(tid('turn-newer').title).toBe('Newer turn (→)')
    expect(tid('turn-new-live').textContent).toBe('')
  })
  it('several newer turns update count and number in place; Shift+click and End jump to the newest', async () => {
    const r = await setup(); await openRow('a')
    latest = 6; turns[5] = turn(5); turns[6] = turn(6)
    r.sStore.sessions.set('a', { ...r.sStore.sessions.get('a'), last_completion_at: iso(Date.now()), finished_turn_count: 3, latest_message: 'x' })
    await new Promise((res) => setTimeout(res, 1000)); await flushPromises(); await flushPromises()
    expect(tid('turn-newer').title).toContain('2 newer turns available (newest: turn 6)')
    await click(tid('turn-newer')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 5 of 6')
    expect(tid('turn-newer').dataset.attention).toBe('true') // stepping keeps the signal until the latest
    expect(tid('turn-newer').title).toContain('1 newer turn available (turn 6)')
    await fireEvent.click(tid('turn-older'), { shiftKey: false }); await flushPromises()
    await fireEvent.click(tid('turn-newer'), { shiftKey: true }); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 6 of 6')
    expect(tid('turn-newer').dataset.attention).toBeUndefined()
    await click(tid('turn-older')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    await fireEvent.keyDown(tid('turn-header'), { key: 'End' }); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 6 of 6')
  })
})

describe('question block (#2511)', () => {
  const sm = (text, extra = {}) => ({ text, truncated: false, total_chars: text.length, message_id: 'x', timestamp: T0 + 10, source: 'user', source_detail: null, sender: null, comm_type: null, comm_summary: null, schedule_name: null, queued: false, slack: null, attachments: [], attachments_count: 0, ...extra })
  const wait = async () => { await new Promise((res) => setTimeout(res, 200)); await flushPromises() }
  it('stepping across trigger types updates label and text each time, with no stale content', async () => {
    turns[1] = turn(1, { starting_message: sm('prompt one') })
    turns[2] = turn(2, { trigger: 'comm', starting_message: sm('from dev text', { source: 'comm', source_detail: 'Dev', sender: { name: 'Dev' }, comm_type: 'task' }) })
    turns[3] = turn(3, { trigger: 'schedule', starting_message: sm('nightly run', { source: 'schedule', source_detail: 'Nightly', schedule_name: 'Nightly' }) })
    turns[4] = turn(4, { trigger: 'queue', starting_message: sm('queued prompt', { source: 'queue', queued: true }) })
    await setup(); await openRow('a')
    expect(tid('turn-start-label').textContent).toBe('Queued')
    expect(tid('turn-start-body').textContent).toContain('queued prompt')
    await click(tid('turn-older')); await wait()
    expect(tid('turn-start-label').textContent).toBe('Scheduled: Nightly')
    expect(tid('turn-start-body').textContent).not.toContain('queued prompt')
    await click(tid('turn-older')); await wait()
    expect(tid('turn-start-label').textContent).toBe('From Dev')
    expect(tid('turn-start-meta').textContent).toContain('task')
    await click(tid('turn-older')); await wait()
    expect(tid('turn-start-label').textContent).toBe('You')
    expect(tid('turn-start-body').textContent).toContain('prompt one')
    expect(qa('[data-testid="turn-start"]')).toHaveLength(1)
  })
  it('precedes the response in reading order, takes no focus and keeps stepping keys working', async () => {
    turns[4] = turn(4, { starting_message: sm('the question') })
    await setup(); await openRow('a')
    const start = tid('turn-start'); const msg = tid('turn-message')
    expect(start.getAttribute('aria-label')).toBe('Question, You')
    expect(start.compareDocumentPosition(msg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(qa('button, a, [tabindex]', start).map((b) => b.getAttribute('aria-label'))).toEqual(['Copy starting message'])
    await key('ArrowLeft', panel()); await wait()
    expect(tid('turn-meta').textContent).toContain('Turn 3 of 4')
  })
  it('every status shows it; a continued turn keeps its note; a waiting turn keeps the prompt after the block', async () => {
    turns[3] = turn(3, { status: 'continued', continued_in: 4, ended_by: 'next_turn', ended_at: null, starting_message: sm('began this') })
    turns[4] = turn(4, { status: 'waiting_on_you', ended_at: null, starting_message: sm('please migrate'),
      pending_prompts: [{ kind: 'permission', tool: 'Bash', input: { command: 'ls' } }] })
    await setup(); await openRow('a')
    expect(tid('turn-start-body').textContent).toContain('please migrate')
    expect(tid('turn-start').compareDocumentPosition(tid('turn-prompt')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await click(tid('turn-older')); await wait()
    expect(tid('turn-start-body').textContent).toContain('began this')
    expect(tid('turn-notes').textContent).toContain('Continued in')
    expect(tid('turn-notes').textContent).toContain('turn 4 ›')
  })
  it('without starting_message (older Backend, or no record) the block is absent and nothing fails', async () => {
    turns[4] = turn(4, { starting_message: null })
    await setup(); await openRow('a')
    expect(tid('turn-start')).toBe(null)
    expect(tid('turn-message')).not.toBe(null)
  })
})

describe('no text and stopped while open', () => {
  it('a running turn without text says so with the mockup copy', async () => {
    turns[4] = turn(4, { status: 'running', ended_at: null, duration_s: null, final_message: null })
    await setup(); await openRow('a')
    expect(tid('turn-message').textContent).toContain('The assistant has not written any text yet.')
  })
  it('a session that stops while the panel is open shows a small neutral banner; one that was stopped does not', async () => {
    const r = await setup(); await openRow('a')
    expect(tid('turn-stopped')).toBe(null)
    r.sStore.sessions.set('a', { ...r.sStore.sessions.get('a'), state: 'terminated' })
    await flushPromises()
    expect(tid('turn-stopped').textContent).toContain('This session was stopped while the panel was open')
    expect(tid('turn-banner')).toBe(null)
    await click(tid('turn-close'))
    r.sStore.sessions.set('b', { ...r.sStore.sessions.get('b'), state: 'terminated' })
    await openRow('b')
    expect(tid('turn-stopped')).toBe(null)
  })
})

describe('layering and motion', () => {
  it('Esc closes the panel before an open options panel (registry priority 100)', async () => {
    await setup()
    await click(tid('portfolio-options-button'))
    expect(tid('portfolio-options-panel')).not.toBe(null)
    await openRow('a')
    await key('Escape')
    expect(panel()).toBe(null)
    expect(tid('portfolio-options-panel')).not.toBe(null)
  })
  it('the slide-in is disabled under prefers-reduced-motion', async () => {
    const { readFileSync } = await import('node:fs')
    const path = await import('node:path')
    const src = readFileSync(path.resolve(process.cwd(), 'src/components/portfolio/PortfolioTurnPanel.vue'), 'utf8')
    expect(src).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.pf-tp-panel \{ animation: none; \} \}/)
  })
})

// Issue #2485: session actions menu + permission mode in the panel header
describe('session actions menu (#2485)', () => {
  const menu = () => tid('portfolio-menu')
  const items = () => qa('[role^="menuitem"]', menu()).map((e) => e.getAttribute('data-key'))
  it('the header button opens the row rule table above the panel, without Show last turn / Select, Open session stays', async () => {
    await setup(); await openRow('a')
    const btn = tid('turn-menu')
    expect(btn.getAttribute('aria-label')).toBe('Session actions for a')
    await click(btn)
    expect(menu().classList.contains('pf-menu-over')).toBe(true)
    const ks = items()
    expect(ks).toContain('open'); expect(ks).toContain('permission-mode'); expect(ks).toContain('manage'); expect(ks).toContain('edit')
    expect(ks).not.toContain('show-turn'); expect(ks).not.toContain('select')
    expect(ks).toEqual(expect.arrayContaining(['mark-unread', 'restart', 'stop', 'new-from-config']))
  })
  it('Esc closes the menu first (focus back on the button), then the panel', async () => {
    await setup(); await openRow('a')
    const btn = tid('turn-menu')
    await click(btn)
    await vi.waitFor(() => expect(menu().contains(document.activeElement)).toBe(true))
    await key('Escape')
    expect(menu()).toBe(null)
    expect(panel()).not.toBe(null)
    expect(document.activeElement).toBe(btn)
    await key('Escape')
    expect(panel()).toBe(null)
  })
  it('focus inside the menu is not pulled back into the panel', async () => {
    await setup(); await openRow('a')
    await click(tid('turn-menu'))
    const first = qa('[role^="menuitem"]', menu())[0]
    first.focus()
    await flushPromises()
    expect(document.activeElement).toBe(first)
  })
  it('Manage session opens the modal over the panel; the panel and URL stay', async () => {
    const r = await setup(); await openRow('a')
    const spy = vi.spyOn(r.ui, 'showModal').mockImplementation(() => {})
    await click(tid('turn-menu'))
    await click(tid('portfolio-menu-item-manage'))
    expect(spy).toHaveBeenCalledWith('manage-session', expect.objectContaining({ fromPortfolio: true }))
    expect(panel()).not.toBe(null)
    expect(r.router.currentRoute.value.query.panel).toBe('a')
  })
  it('Edit session leaves the page; Back returns to the panel', async () => {
    const r = await setup(); await openRow('a')
    r.router.addRoute({ path: '/settings/session/:id/:section?', name: 'settings-session', component: stub })
    await click(tid('turn-menu'))
    await click(tid('portfolio-menu-item-edit'))
    await flushPromises()
    expect(r.router.currentRoute.value.name).toBe('settings-session')
    expect(panel()).toBe(null)
    await r.router.push('/portfolio?panel=a'); await settle()
    expect(panel()).not.toBe(null)
  })
  it('Stop terminates in place: the panel stays, the stopped note shows, a toast confirms', async () => {
    const r = await setup(); await openRow('a')
    api.post.mockImplementation(async (url) => { if (url.endsWith('/terminate')) r.sStore.updateSession('a', { state: 'terminated', is_processing: false }); return {} })
    await click(tid('turn-menu'))
    await click(tid('portfolio-menu-item-stop'))
    await vi.waitFor(() => expect(tid('turn-stopped')).not.toBe(null))
    expect(panel()).not.toBe(null)
    expect(document.body.textContent).toContain('Stopped a')
  })

  describe('permission mode', () => {
    it('the chip shows the current mode and follows live changes', async () => {
      const r = await setup([]); await openRow('a')
      expect(tid('turn-mode').textContent).toContain('Manual')
      r.sStore.updateSession('a', { current_permission_mode: 'plan' }); await flushPromises()
      expect(tid('turn-mode').textContent).toContain('Plan')
    })
    it('the chip opens the picker (six modes, current checked); choosing posts the mode, toasts, panel stays', async () => {
      const r = await setup({ sessions: [sess('a', { current_permission_mode: 'acceptEdits', last_completion_at: iso((T0 + 450) * 1000) }), sess('b')] }); await openRow('a')
      await click(tid('turn-mode'))
      expect(menu().classList.contains('pf-menu-over')).toBe(true)
      const radios = qa('[role="menuitemradio"]', menu())
      expect(radios).toHaveLength(6)
      expect(radios.filter((e) => e.getAttribute('aria-checked') === 'true').map((e) => e.getAttribute('data-key'))).toEqual(['mode:acceptEdits'])
      await click(tid('portfolio-menu-item-mode:plan'))
      expect(api.post).toHaveBeenCalledWith('/api/sessions/a/permission-mode', { mode: 'plan' })
      expect(r.sStore.getSession('a').current_permission_mode).toBe('plan')
      expect(document.body.textContent).toContain('Plan permission mode')
      expect(panel()).not.toBe(null)
      expect(document.activeElement).toBe(tid('turn-mode'))
    })
    it('the menu item opens the same picker anchored to the menu button; a rejected mode toasts and keeps the old one', async () => {
      const r = await setup(); await openRow('a')
      api.post.mockRejectedValueOnce(Object.assign(new Error('boom'), { data: { detail: 'Mode not supported' } }))
      errorSpy.mockClear()
      await click(tid('turn-menu'))
      await click(tid('portfolio-menu-item-permission-mode'))
      expect(qa('[role="menuitemradio"]', menu())).toHaveLength(6)
      await click(tid('portfolio-menu-item-mode:auto'))
      expect(document.body.textContent).toContain('Could not set the permission mode of a: Mode not supported')
      expect(r.sStore.getSession('a').current_permission_mode).toBeUndefined()
      errorSpy.mockClear()
    })
    it('a starting session cannot change mode (chip disabled)', async () => {
      await setup({ sessions: [sess('a', { state: 'starting' }), sess('b')] })
      await click(row('a')); await vi.waitFor(() => expect(panel()).not.toBe(null))
      expect(tid('turn-mode').disabled).toBe(true)
    })
    it('does not touch the reply bar or an answerable prompt', async () => {
      await setup(); await openRow('a')
      const before = !!tid('turn-reply')
      await click(tid('turn-mode')); await key('Escape')
      expect(!!tid('turn-reply')).toBe(before)
    })
  })
})

describe('header headline (issue #2543)', () => {
  const visible = () => !tid('turn-headline').classList.contains('pf-sr')
  it('a finished turn does not restate its headline in the header, but keeps it as the accessible description', async () => {
    await setup(); await openRow('a')
    const h = tid('turn-headline')
    expect(visible()).toBe(false)
    expect(h.textContent).toBe('Headline 4')
    expect(panel().getAttribute('aria-describedby')).toBe(h.id)
    // the list entry and the final message block are unchanged
    expect(tid('turn-since').textContent).toContain('Headline 4')
    expect(tid('md-stub').textContent).toBe('Final message 4')
  })
  it.each([
    ['running', { status: 'running', ended_at: null }],
    ['waiting_on_you', { status: 'waiting_on_you', ended_at: null }],
    ['error', { status: 'error', ended_by: 'error' }],
    ['interrupted', { status: 'interrupted', ended_by: 'interrupt' }],
  ])('a %s turn keeps the headline line', async (_n, extra) => {
    turns[4] = turn(4, extra)
    await setup(); await openRow('a')
    expect(visible()).toBe(true)
  })
  it.each(['permission', 'question', 'error'])('a done turn whose headline rule is %s keeps the headline line', async (rule) => {
    turns[4] = turn(4, { headline: { text: 'Needs a look', rule } })
    await setup(); await openRow('a')
    expect(visible()).toBe(true)
  })
  it('stepping between turns of different statuses follows the rule without moving the body scroll', async () => {
    turns[3] = turn(3, { status: 'error', ended_by: 'error' })
    await setup(); await openRow('a')
    expect(visible()).toBe(false)
    await click(tid('turn-older')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(tid('turn-meta').textContent).toContain('Turn 3 of 4')
    expect(visible()).toBe(true)
    await click(tid('turn-newer')); await new Promise((res) => setTimeout(res, 200)); await flushPromises()
    expect(visible()).toBe(false)
  })
})
