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
import { __resetPortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'
import { PANEL_MODE_KEY, __resetPortfolioPanelMode } from '@/composables/usePortfolioPanelMode'
import { useDraftStore } from '@/stores/drafts'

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
  localStorage.clear(); __resetPortfolioViewOptions(); viewport(1400)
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
function viewport(w) {
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: w })
  window.dispatchEvent(new Event('resize'))
  __resetPortfolioPanelWidth(); __resetPortfolioPanelMode()
}
const rootEl = () => tid('turn-panel-root')
const pressed = () => tid('turn-layout-toggle').getAttribute('aria-pressed')

describe('non-blocking fly-in (desktop)', () => {
  it('has no backdrop, nothing inert, a non-modal dialog; the timeline stays clickable', async () => {
    await setup(); await openRow('a')
    expect(tid('turn-scrim')).toBe(null)
    expect(rootEl().getAttribute('data-mode')).toBe('flyin')
    expect(panel().getAttribute('role')).toBe('dialog')
    expect(panel().getAttribute('aria-modal')).toBe('false')
    expect(qa('[inert]').length).toBe(0)
  })
  it('a row click on another session switches in place: URL, name, latest turn, row marker; the same row is a no-op', async () => {
    const r = await setup(); await openRow('a')
    const body = tid('turn-panel')
    await click(row('b')); await settle()
    expect(tid('turn-panel')).toBe(body) // same element: no close / reopen
    expect(tid('turn-name').textContent).toBe('b')
    expect(r.router.currentRoute.value.query.panel).toBe('b')
    expect(row('b').getAttribute('data-turn-open')).toBe('true')
    expect(row('b').getAttribute('aria-current')).toBe('true')
    expect(row('a').getAttribute('data-turn-open')).toBe(null)
    await click(row('b'))
    expect(tid('turn-name').textContent).toBe('b')
    expect(tid('turn-live').textContent).toContain('b: turn 4 of 4')
  })
  it('drafts stay per session across the switch', async () => {
    const r = await setup(); await openRow('a')
    const drafts = useDraftStore(r.pinia)
    drafts.setMessage('a', 'half typed for a')
    await click(row('b')); await settle()
    expect(drafts.message('b')).toBe('')
    expect(drafts.message('a')).toBe('half typed for a')
    await click(row('a')); await settle()
    expect(drafts.message('a')).toBe('half typed for a')
  })
  it('select mode: a row click toggles selection and does not switch the panel', async () => {
    await setup(); await openRow('a')
    await click(tid('portfolio-menu-button', row('a')))
    await click(tid('portfolio-menu-item-select'))
    await click(row('b'))
    expect(tid('turn-name').textContent).toBe('a')
    expect(row('b').getAttribute('data-selected')).toBe('true')
  })
  it('Esc closes a timeline menu before the panel, then the panel', async () => {
    await setup(); await openRow('a')
    await click(tid('portfolio-menu-button', row('b')))
    expect(q('.pf-menu')).not.toBe(null)
    await key('Escape')
    expect(q('.pf-menu')).toBe(null)
    expect(panel()).not.toBe(null)
    await key('Escape')
    expect(panel()).toBe(null)
  })
  it('the close button works and focus returns to the opener row', async () => {
    await setup(); await openRow('a')
    await click(tid('turn-close'))
    expect(panel()).toBe(null)
    expect(document.activeElement).toBe(row('a'))
  })
})

describe('split view', () => {
  it('the header toggle docks the panel: complementary region, the page makes room, choice persists', async () => {
    await setup(); await openRow('a')
    expect(pressed()).toBe('false')
    await click(tid('turn-layout-toggle'))
    expect(pressed()).toBe('true')
    expect(rootEl().getAttribute('data-mode')).toBe('split')
    expect(panel().getAttribute('role')).toBe('complementary')
    expect(panel().hasAttribute('aria-modal')).toBe(false)
    expect(tid('turn-scrim')).toBe(null)
    expect(q('[data-testid="portfolio-view"]').classList.contains('pf-split')).toBe(true)
    expect(q('[data-testid="portfolio-view"]').style.getPropertyValue('--pf-split-w')).toBe('467px') // no stored width: the split view opens at 1/3
    expect(localStorage.getItem(PANEL_MODE_KEY)).toBe('split')
    await click(tid('turn-layout-toggle'))
    expect(rootEl().getAttribute('data-mode')).toBe('flyin')
    expect(localStorage.getItem(PANEL_MODE_KEY)).toBe('flyin')
  })
  it('opens docked when the stored choice is split; row clicks switch; Esc closes; the page gets its width back', async () => {
    localStorage.setItem(PANEL_MODE_KEY, 'split'); __resetPortfolioPanelMode()
    await setup(); await openRow('a')
    expect(rootEl().getAttribute('data-mode')).toBe('split')
    await click(row('b')); await settle()
    expect(tid('turn-name').textContent).toBe('b')
    await key('Escape')
    expect(panel()).toBe(null)
    expect(q('[data-testid="portfolio-view"]').classList.contains('pf-split')).toBe(false)
  })
  it('an invalid stored choice falls back to the fly-in', async () => {
    localStorage.setItem(PANEL_MODE_KEY, 'dock'); __resetPortfolioPanelMode()
    await setup(); await openRow('a')
    expect(rootEl().getAttribute('data-mode')).toBe('flyin')
  })
  it('the resize handle works in split view and the width is capped so the timeline keeps room', async () => {
    localStorage.setItem(PANEL_MODE_KEY, 'split'); __resetPortfolioPanelMode()
    await setup(); await openRow('a')
    const h = tid('turn-resizer')
    expect(h.getAttribute('aria-valuemax')).toBe('760') // 1400 - 640
    await fireEvent.keyDown(h, { key: 'End' })
    expect(q('[data-testid="portfolio-view"]').style.getPropertyValue('--pf-split-w')).toBe('760px')
    await fireEvent.keyDown(h, { key: 'Home' })
    expect(q('[data-testid="portfolio-view"]').style.getPropertyValue('--pf-split-w')).toBe('467px')
  })
})

describe('narrow desktop and phone', () => {
  it('between 601 and 1099 px the panel stays modal and the toggle is disabled with its reason', async () => {
    viewport(900)
    await setup(); await openRow('a')
    expect(tid('turn-scrim')).not.toBe(null)
    expect(panel().getAttribute('aria-modal')).toBe('true')
    const t = tid('turn-layout-toggle')
    expect(t.getAttribute('aria-disabled')).toBe('true')
    expect(t.title).toContain('1100')
    await click(t)
    expect(rootEl().getAttribute('data-mode')).toBe('modal')
    expect(localStorage.getItem(PANEL_MODE_KEY)).toBe(null)
  })
  it('on a phone there is no toggle and the panel is modal', async () => {
    viewport(390)
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    __resetPortfolioPanelWidth()
    await setup(); await openRow('a')
    expect(tid('turn-layout-toggle')).toBe(null)
    expect(tid('turn-scrim')).not.toBe(null)
    delete window.matchMedia
  })
})
