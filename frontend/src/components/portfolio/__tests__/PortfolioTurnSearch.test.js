import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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
let listRes = []
let listLinks = []
let latest
let indexCalls
let searchPages
let searchUrls
const turn = (n, extra = {}) => ({
  number: n, message_id: `m${n}`, status: 'done', started_at: T0 + n * 100, ended_at: T0 + n * 100 + 50, duration_s: 50, paused_s: 0,
  trigger: 'user', trigger_detail: null, ended_by: 'result', continued_in: null, segments: 1, unprompted_segments: 0,
  headline: { text: `Headline ${n}`, rule: 'short_message' }, final_message: { message_id: `f${n}`, text: `Final message ${n}`, truncated: false, total_chars: 15 },
  pending_prompts: [], tool_calls: [], tool_calls_total: 0, tool_calls_truncated: false, links: [], resources: [], ...extra,
})
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (url.endsWith('/history_index')) { indexCalls.push(url); return { history_id: 'h', total_bytes: 1000, turns: [[`b:100`, 'm1', 1], [`b:300`, 'm2', 1], [`b:500`, 'm3', 1], [`b:700`, 'm4', 1]] } }
    if (url.endsWith('/links')) return { links: listLinks }
    if (url.endsWith('/resources')) return { resources: listRes, total: listRes.length, has_more: false }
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
  api.get.mockImplementation(async (url) => {
    if (String(url).includes('/search?')) { searchUrls.push(String(url)); const p = searchPages.shift(); if (p instanceof Error) throw p; return p }
    return { stopped_session_ids: [], processing_session_ids: [] }
  })
  api.post.mockResolvedValue({}); api.put.mockResolvedValue({})
  searchPages = []
  searchUrls = []
  latest = 4
  indexCalls = []
  listRes = []; listLinks = []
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



const res = (messageId, off, extra = {}) => ({ message_id: messageId, tool_id: null, field: 'content', match_start: 0, match_length: 6, snippet: `a needle in ${messageId}`, occurrence_index: 0, cursor: `b:${off}`, ...extra })
const page = (results, extra = {}) => ({ results, next_cursor: null, exhausted: true, history_id: 'h', ...extra })
const typeQuery = async (v) => {
  await click(tid('turn-search-open'))
  await fireEvent.update(tid('turn-search-input'), v)
  await new Promise((r) => setTimeout(r, 260))
  await flushPromises()
}
const results = () => qa('[data-testid="search-result"]')
const marks = () => qa('mark.message-search-highlight', panel())

describe('turn panel search (#2618)', () => {
  it('lists newest-first hits with turn numbers and moves to the turn, highlighting the final message', async () => {
    turns[2] = turn(2, { final_message: { message_id: 'f2', text: 'The needle is here', truncated: false, total_chars: 18 } })
    searchPages = [page([res('f4', 710), res('f2', 320)])]
    await setup(); await openRow('a')
    await typeQuery('needle')
    expect(searchUrls[0]).toMatch(/^\/api\/sessions\/a\/search\?q=needle&client_id=/)
    await vi.waitFor(() => expect(results().map((r) => r.textContent)).toEqual([expect.stringContaining('Turn 4'), expect.stringContaining('Turn 2')]))
    expect(indexCalls).toEqual(['/api/sessions/a/history_index'])
    await click(results()[1])
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 2'))
    await vi.waitFor(() => expect(marks()).toHaveLength(1), { timeout: 2000 })
    expect(marks()[0].textContent.toLowerCase()).toBe('needle')
    expect(tid('search-results')).toBe(null)
    expect(tid('search-hit-pos').textContent).toContain('Result 2 of 2')
  })

  it('a hit the panel cannot show opens the turn with a notice and "Open in session at this match"', async () => {
    searchPages = [page([res('inter', 320, { snippet: 'x needle y' })])]
    const r = await setup(); await openRow('a')
    await typeQuery('needle')
    await vi.waitFor(() => expect(results()).toHaveLength(1))
    await click(results()[0])
    await vi.waitFor(() => expect(tid('search-hit-notice')).not.toBe(null))
    expect(tid('search-hit-notice').textContent).toContain('intermediate message')
    expect(marks()).toHaveLength(0)
    const r2 = r
    await click(tid('search-hit-open'))
    await vi.waitFor(() => expect(r2.router.currentRoute.value.name).toBe('session'))
    expect(r2.router.currentRoute.value.query.msg).toBe('inter')
  })

  it('Esc closes the list, then ends the search, then the panel', async () => {
    searchPages = [page([res('f4', 710)])]
    await setup(); await openRow('a')
    await typeQuery('needle')
    await vi.waitFor(() => expect(results()).toHaveLength(1))
    await click(results()[0])
    await click(tid('search-hit-results'))
    expect(tid('search-results')).not.toBe(null)
    await key('Escape')
    expect(tid('search-results')).toBe(null)
    expect(tid('search-hitbar')).not.toBe(null)
    await key('Escape')
    expect(tid('search-hitbar')).toBe(null)
    expect(tid('turn-search-input')).toBe(null)
    expect(panel()).not.toBe(null)
    await key('Escape')
    await vi.waitFor(() => expect(panel()).toBe(null))
  })

  it('shows busy and empty states in the list, with Retry', async () => {
    searchPages = [Object.assign(new Error('busy'), { status: 503 }), page([])]
    await setup(); await openRow('a')
    await typeQuery('needle')
    await vi.waitFor(() => expect(tid('search-error').textContent).toContain('busy'))
    await click(tid('search-retry'))
    await vi.waitFor(() => expect(tid('search-empty').textContent).toContain('No results'))
  })

  it('snippets are plain text (no markup is interpreted)', async () => {
    searchPages = [page([res('f4', 710, { snippet: '<img src=x onerror=alert(1)> needle' })])]
    await setup(); await openRow('a')
    await typeQuery('needle')
    await vi.waitFor(() => expect(results()).toHaveLength(1))
    expect(results()[0].querySelector('img')).toBe(null)
    expect(results()[0].textContent).toContain('<img src=x')
  })

  it('opening the tray closes the list', async () => {
    listRes = [{ resource_id: 'r1', title: 'Plan', original_name: 'plan.md', format: 'md', mime_type: 'text/markdown', version_number: 1, timestamp: 1766000000, version_count: 1 }]
    searchPages = [page([res('f4', 710)])]
    await setup(); await openRow('a')
    await typeQuery('needle')
    await vi.waitFor(() => expect(results()).toHaveLength(1))
    await click(tid('tray-resources'))
    expect(tid('search-results')).toBe(null)
  })
})
