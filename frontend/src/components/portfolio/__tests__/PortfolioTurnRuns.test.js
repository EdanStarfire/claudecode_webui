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

// Issue #2548: previous runs in the turn panel (disclosure, archived mode) through the real page.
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
const RUNS = {
  session_id: 'a', run: 4, run_count: 3, truncated: false,
  runs: [
    { number: 3, started_at: T0 - 300, ended_at: T0 - 100, archive_id: 'A3', available: true, reason: null, turns: 38 },
    { number: 2, started_at: T0 - 600, ended_at: T0 - 300, archive_id: null, available: false, reason: 'no_archive', turns: null },
    { number: 1, started_at: T0 - 900, ended_at: T0 - 600, archive_id: 'A1', available: true, reason: null, turns: 3 },
  ],
}
let archTurns, archFail
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (url.endsWith('/runs')) { if (url.includes('/b/')) return { session_id: 'b', run: 1, run_count: 0, truncated: false, runs: [] }; return RUNS }
    if (!url.includes('/turns')) return { server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] }
    const arch = url.includes('/archives/')
    if (arch && archFail) throw Object.assign(new Error('nf'), { status: 404, data: { detail: 'Archive not found' } })
    const set = arch ? archTurns : turns
    const n0 = Object.keys(set).length
    const base = { history_id: arch ? 'ha' : 'h', total_turns: n0, latest_turn: n0, has_more_before: false, next_before: null }
    if (params.view === 'headlines') {
      return { ...base, turns: Array.from({ length: n0 }, (_, i) => n0 - i).map((n) => { const t = set[n]; return { number: n, message_id: t.message_id, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in, pending_kinds: [] } }) }
    }
    const n = (params.before ?? n0 + 1) - 1
    return { ...base, turns: set[n] ? [set[n]] : [] }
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
  archFail = false
  archTurns = { 1: turn(1, { headline: { text: 'Archived one', rule: 'short_message' }, final_message: { text: 'Archived final 1', truncated: false, total_chars: 16 } }), 2: turn(2, { headline: { text: 'Archived two', rule: 'short_message' }, final_message: { text: 'Archived final 2', truncated: false, total_chars: 16 } }), 3: turn(3, { status: 'interrupted', ended_by: 'archive', headline: { text: 'Archived three', rule: 'short_message' }, final_message: { text: 'Archived final 3', truncated: false, total_chars: 16 } }) }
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


const runRow = (n) => q(`[data-testid="turn-runs"] [data-run="${n}"]`)

describe('Previous runs disclosure', () => {
  it('is collapsed, counts the runs, and lists them newest first with dates, turns and Open', async () => {
    await setup()
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    const toggle = tid('turn-runs-toggle')
    expect(toggle.textContent).toContain('Previous runs · 3')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(tid('turn-runs-list').style.display).toBe('none')
    await click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(qa('[data-testid="turn-runs"] [data-run]').map((e) => e.dataset.run)).toEqual(['3', '2', '1'])
    expect(runRow(3).textContent).toMatch(/Run 3.*· 38 turns/)
    expect(runRow(1).textContent).toMatch(/· 3 turns/)
    expect(tid('turn-run-open', runRow(3)).disabled).toBe(false)
  })
  it('a run without an archive is listed as unavailable with the reason; Open is disabled', async () => {
    await setup()
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    const r2 = runRow(2)
    expect(r2.getAttribute('data-available')).toBe('false')
    expect(tid('turn-run-unavailable', r2).textContent).toBe('No archive kept')
    const open = tid('turn-run-open', r2)
    expect(open.disabled).toBe(true)
    expect(open.getAttribute('aria-label')).toMatch(/unavailable: No archive kept/)
    expect(open.title).toMatch(/Archiving was off/)
  })
  it('a session that never reset has no disclosure and no archive request is made', async () => {
    await setup()
    await openRow('b')
    await flushPromises()
    expect(tid('turn-runs')).toBe(null)
    expect(apiGet.mock.calls.some((c) => c[0].includes('/archives/'))).toBe(false)
  })
  it('no archive content is requested until Open', async () => {
    await setup()
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    expect(apiGet.mock.calls.some((c) => c[0].includes('/archives/'))).toBe(false)
  })
  it('the run list failing is an inline message with Retry, never an error page', async () => {
    await setup()
    const orig = apiGet.getMockImplementation()
    apiGet.mockImplementation(async (url, o) => { if (url.endsWith('/runs')) throw Object.assign(new Error('x'), { status: 500 }); return orig(url, o) })
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    expect(tid('turn-runs-error').textContent).toMatch(/Could not load the earlier runs/)
    apiGet.mockImplementation(orig)
    await click(tid('turn-runs-retry'))
    await vi.waitFor(() => expect(runRow(3)).not.toBe(null))
  })
})

describe('an archived run in the panel', () => {
  const openRun3 = async () => {
    const r = await setup()
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    await click(tid('turn-run-open', runRow(3)))
    await vi.waitFor(() => expect(tid('turn-run-banner')).not.toBe(null))
    await vi.waitFor(() => expect(panel().textContent).toContain('Archived final 3'))
    return r
  }
  it('Open shows the run: banner, read-only header, its own turns, URL state', async () => {
    const r = await openRun3()
    expect(tid('turn-run-banner-text').textContent).toMatch(/^Run 3 · archived · \w{3} \d+(, \d{4})? to \w{3} \d+(, \d{4})?$/)
    expect(tid('turn-meta').textContent).toContain('Turn 3 of 3 (latest) in this run')
    expect(tid('turn-meta').textContent).toContain('Interrupted')
    expect(tid('turn-run').textContent).toBe('Run 3 · archived')
    expect(r.router.currentRoute.value.query).toMatchObject({ panel: 'a', run: 'A3' })
    expect(apiGet.mock.calls.some((c) => c[0] === '/api/projects/p1/archives/a/A3/turns')).toBe(true)
    expect(tid('turn-since').textContent).toMatch(/Turns in this run · 3 turns loaded/)
    expect(tid('turn-runs')).toBe(null) // the disclosure belongs to the current run
  })
  it('live actions are gone: no reply bar, mark read, mode chip, session menu, answer controls; Open session reads "View in archive"', async () => {
    await openRun3()
    expect(tid('turn-reply')).toBe(null)
    expect(tid('turn-mark-read')).toBe(null)
    expect(tid('turn-mode')).toBe(null)
    expect(tid('turn-menu')).toBe(null)
    expect(tid('turn-open-session').getAttribute('aria-label')).toBe('View in archive at this turn')
    expect(panel().querySelector('[data-testid="turn-action-needed"]')).toBe(null)
  })
  it('opening a run never changes read state', async () => {
    const r = await setup()
    const markRead = vi.spyOn(r.sStore, 'markRead')
    const before = JSON.stringify(r.sStore.getSession('a'))
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    await click(tid('turn-run-open', runRow(3)))
    await vi.waitFor(() => expect(tid('turn-run-banner')).not.toBe(null))
    await click(tid('turn-older')); await click(tid('turn-newer'))
    expect(markRead).not.toHaveBeenCalled()
    expect(JSON.stringify(r.sStore.getSession('a'))).toBe(before)
  })
  it('stepping reads the archive one turn at a time', async () => {
    await openRun3()
    apiGet.mockClear()
    await click(tid('turn-older'))
    await vi.waitFor(() => expect(tid('md-stub').textContent).toBe('Archived final 2'))
    const reqs = apiGet.mock.calls.filter((c) => c[0].includes('/turns'))
    expect(reqs.length).toBeGreaterThan(0)
    expect(reqs.every((c) => c[0] === '/api/projects/p1/archives/a/A3/turns')).toBe(true)
    expect(reqs.filter((c) => c[1].params.view === 'full').every((c) => c[1].params.limit === 1)).toBe(true)
    expect(tid('turn-meta').textContent).toContain('Turn 2 of 3')
  })
  it('Back to current run, then the live turns return; Esc steps back before closing', async () => {
    const r = await openRun3()
    await click(tid('turn-run-back'))
    await vi.waitFor(() => expect(tid('turn-run-banner')).toBe(null))
    await vi.waitFor(() => expect(tid('md-stub').textContent).toBe('Final message 4'))
    expect(r.router.currentRoute.value.query.run).toBeUndefined()
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    await click(tid('turn-run-open', runRow(3)))
    await vi.waitFor(() => expect(tid('turn-run-banner')).not.toBe(null))
    await key('Escape')
    await vi.waitFor(() => expect(tid('turn-run-banner')).toBe(null))
    expect(panel()).not.toBe(null)
    await key('Escape')
    expect(panel()).toBe(null)
  })
  it('a missing archive is an inline message with a way back', async () => {
    archFail = true
    await setup()
    await openRow('a')
    await vi.waitFor(() => expect(tid('turn-runs')).not.toBe(null))
    await click(tid('turn-runs-toggle'))
    await click(tid('turn-run-open', runRow(3)))
    await vi.waitFor(() => expect(tid('turn-archive-missing')).not.toBe(null))
    expect(tid('turn-archive-missing').textContent).toMatch(/no longer exists/)
    await click(q('button', tid('turn-archive-missing')))
    await vi.waitFor(() => expect(tid('turn-run-banner')).toBe(null))
  })
})
