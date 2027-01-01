import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import TurnPanelLayer from '@/components/portfolio/TurnPanelLayer.vue'
import { provideTurnPanelHost } from '@/composables/useTurnPanelHost'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { usePortfolioFollowupsStore } from '@/stores/portfolioFollowups'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
vi.mock('@/components/common/MarkdownView.vue', () => ({
  default: { props: ['content'], template: '<div class="md-stub" data-testid="md-stub">{{ content }}</div>' },
}))

// Issue #2674 (follow-up history H5): the Follow-ups tray and the per-turn list in the turn panel, through the real page.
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
const at = (m) => new Date(Date.UTC(2026, 11, 20, 10, m)).toISOString()
const hist = (m, extra = {}) => ({ at: at(m), actor: 'agent', from: 'open', to: 'open', reason: null, turn: 3, run: 4, ...extra })
let FOLLOWUPS
const baseFollowups = () => [
  { followup_id: 'f1', session_id: 'a', what: 'Verify the release build', status: 'open', source: 'agent', created_at: at(0), updated_at: at(30), created_turn: 2, created_run: 4, action_count: 2,
    history: [hist(10, { update: true, reason: 'Still failing on arm64', turn: 3 }), hist(30, { actor: 'owner', from: 'open', to: 'replied', turn: 4, reply: { text: 'Please retry on arm64', delivered_at: at(31) } })] },
  { followup_id: 'f2', session_id: 'a', what: 'Ask legal about the licence', status: 'done', source: 'agent', created_at: at(1), updated_at: at(40), created_turn: 2, created_run: 1, action_count: 1,
    history: [hist(40, { to: 'done', reason: 'Legal agreed', turn: 3, run: 1 })] },
  { followup_id: 'f3', session_id: 'a', what: 'Rotate the staging key', status: 'done', source: 'owner', created_at: at(2), updated_at: at(20), created_turn: null, created_run: null, action_count: 1,
    history: [hist(20, { actor: 'agent', to: 'done', reason: 'Rotated', turn: 6, run: 2 })] },
]
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (url.endsWith('/runs')) { if (url.includes('/b/')) return { session_id: 'b', run: 1, run_count: 0, truncated: false, runs: [] }; return RUNS }
    if (url.endsWith('/followups/with-actions')) return url.includes('/b/') ? { followups: [], total: 0, truncated: false } : { followups: FOLLOWUPS, total: FOLLOWUPS.length, truncated: false }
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
  FOLLOWUPS = baseFollowups()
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

const trayBtn = () => tid('tray-followups')
const dropdown = () => tid('followups-dropdown')
const rowOf = (id) => q(`[data-testid="fu-row"][data-followup-id="${id}"]`)
const actionLinks = (id) => qa('[data-testid="fu-action-link"]', rowOf(id))
const openTray = async () => { await click(trayBtn()); await vi.waitFor(() => expect(dropdown()).not.toBe(null)) }
const openFollowups = async () => { const r = await setup(); await openRow('a'); await vi.waitFor(() => expect(trayBtn()).not.toBe(null)); return r }

describe('follow-ups button', () => {
  it('shows "N open · M done" on every turn and is absent for a session without follow-ups', async () => {
    await openFollowups()
    expect(trayBtn().textContent).toContain('Follow-ups')
    expect(tid('tray-followups-count').textContent).toBe('1 open · 2 done')
    expect(trayBtn().getAttribute('aria-label')).toBe('Follow-ups, 1 open · 2 done')
    await click(tid('turn-older')); await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 3'))
    expect(trayBtn()).not.toBe(null)
    await key('Escape')
    await openRow('b')
    expect(trayBtn()).toBe(null)
    expect(tid('turn-tray')).toBe(null)
  })
})

describe('follow-ups tray', () => {
  it('lists open first, then completed, nested, with status, title, last action, time and count; Esc closes the tray before the panel', async () => {
    await openFollowups(); await openTray()
    expect(dropdown().getAttribute('role')).toBe('dialog')
    expect(dropdown().closest('.pf-tp-bodywrap')).not.toBe(null)
    expect(qa('[data-testid^="fu-group-"]').map((e) => e.textContent)).toEqual(['Open · 1', 'Completed · 2'])
    expect(qa('[data-testid="fu-row"]').map((e) => e.dataset.followupId)).toEqual(['f1', 'f2', 'f3']) // f2 closed after f3
    const r = rowOf('f1')
    expect(tid('fu-status', r).textContent).toBe('Open')
    expect(tid('fu-title', r).textContent).toBe('Verify the release build')
    expect(tid('fu-meta', r).textContent).toContain('Last: Replied by you')
    expect(tid('fu-count', r).textContent).toBe('3 actions')
    expect(tid('fu-actions', r)).toBe(null)
    await vi.waitFor(() => expect(document.activeElement).toBe(tid('tray-filter')))
    await click(tid('fu-toggle', r))
    expect(qa('[data-testid="fu-action-verb"]', r).map((e) => e.textContent)).toEqual(['Asked', 'Updated', 'Replied'])
    expect(qa('[data-testid="fu-action-text"]', r).map((e) => e.textContent)).toEqual(['Still failing on arm64', 'Please retry on arm64'])
    expect(tid('fu-action-sent', r).textContent).toBe('Sent to the session')
    await key('Escape')
    expect(dropdown()).toBe(null)
    expect(panel()).not.toBe(null)
    expect(document.activeElement).toBe(trayBtn())
    await key('Escape')
    expect(panel()).toBe(null)
  })
  it('filter matches titles and action text and keeps focus', async () => {
    await openFollowups(); await openTray()
    const f = tid('tray-filter')
    await fireEvent.update(f, 'arm64'); await flushPromises()
    expect(qa('[data-testid="fu-row"]').map((e) => e.dataset.followupId)).toEqual(['f1'])
    expect(tid('fu-action-match')).not.toBe(null)
    await fireEvent.update(f, 'licence'); await flushPromises()
    expect(qa('[data-testid="fu-row"]').map((e) => e.dataset.followupId)).toEqual(['f2'])
    await fireEvent.update(f, 'zzz'); await flushPromises()
    expect(tid('tray-empty').textContent).toContain('Nothing matches')
  })
  it('updates live while open (followup_updated reloads the actions)', async () => {
    const r = await openFollowups(); await openTray()
    FOLLOWUPS[0] = { ...FOLLOWUPS[0], action_count: 3, history: [...FOLLOWUPS[0].history, hist(50, { to: 'done', from: 'replied', reason: 'Done now', turn: 5 })], status: 'done' }
    usePortfolioFollowupsStore(r.pinia).onUpdated({ session_id: 'a', followup_id: 'f1' })
    await vi.waitFor(() => expect(tid('tray-followups-count').textContent).toBe('0 open · 3 done'), { timeout: 2000 })
    expect(qa('[data-testid^="fu-group-"]').map((e) => e.textContent)).toEqual(['Completed · 3'])
  })
  it('a turn link of the current run closes the tray, opens that turn and marks the follow-up in its list', async () => {
    await openFollowups(); await openTray()
    await click(tid('fu-toggle', rowOf('f1')))
    const links = actionLinks('f1')
    expect(links.map((l) => l.textContent.trim())).toEqual(['Turn 2 ›', 'Turn 3 ›', 'Turn 4 ›'])
    await click(links[1])
    expect(dropdown()).toBe(null)
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 3'))
    await vi.waitFor(() => expect(tid('turn-followups')).not.toBe(null))
    const mine = qa('[data-testid="turn-followup"]')
    expect(mine.map((e) => e.dataset.followupId)).toEqual(['f1']) // f1's update is in turn 3; f2 / f3 are other runs
    expect(tid('turn-followup-marked', mine[0])).not.toBe(null)
    await click(tid('turn-older')); await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 2'))
    expect(tid('turn-followup-marked')).toBe(null) // moving on ends the mark
  })
  it('a link into an earlier run opens that run\'s archived turn; a run without an archive shows its time only', async () => {
    await openFollowups(); await openTray()
    await click(tid('fu-toggle', rowOf('f2')))
    const links = actionLinks('f2')
    expect(links.map((l) => l.textContent.trim())).toEqual(['Run 1 · turn 2 ›', 'Run 1 · turn 3 ›'])
    await click(links[1])
    await vi.waitFor(() => expect(tid('turn-run-banner')).not.toBe(null))
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 3'))
    await vi.waitFor(() => expect(panel().textContent).toContain('Archived final 3'))
    await vi.waitFor(() => expect(tid('turn-followup-marked')).not.toBe(null))
    expect(tid('turn-followup-title').textContent).toBe('Ask legal about the licence')
    await click(trayBtn())
    await click(tid('fu-toggle', rowOf('f3')))
    expect(actionLinks('f3')).toEqual([]) // run 2 has no archive
    expect(qa('[data-testid="fu-action-time"]', rowOf('f3')).length).toBe(2)
  })
  it('from a turn, choosing a follow-up opens the tray at it (expanded and marked)', async () => {
    await openFollowups()
    await click(tid('turn-older')); await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 3'))
    await vi.waitFor(() => expect(tid('turn-followups')).not.toBe(null))
    expect(tid('turn-followups').textContent).toContain('Follow-ups in this turn · 1')
    await click(tid('turn-followup-open'))
    await vi.waitFor(() => expect(dropdown()).not.toBe(null))
    expect(rowOf('f1').querySelector('[data-testid="fu-actions"]')).not.toBe(null)
    expect(rowOf('f1').classList.contains('pf-fur-marked')).toBe(true)
  })
  it('the latest turn lists its own actions; a turn without any has no list', async () => {
    await openFollowups()
    await vi.waitFor(() => expect(tid('turn-followup-verb').textContent).toBe('Replied')) // turn 4 holds the reply
    await click(tid('turn-older')); await click(tid('turn-older')); await click(tid('turn-older'))
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 1'))
    expect(tid('turn-followups')).toBe(null)
  })
})

// Issue #2675: the Follow-ups page opens a session at one follow-up: the tray opens at it and the panel goes to the latest turn with an action in the period.
describe('open at a follow-up (issue #2675)', () => {
  const Host = { components: { TurnPanelLayer }, setup() { const host = provideTurnPanelHost({ routeName: 'portfolio' }); window.__host = host; return { attrs: host.hostRootAttrs } }, template: '<div v-bind="attrs"><TurnPanelLayer /></div>' }
  const openAt = async (endMinute) => {
    const r = renderWithStores(Host, { routes, initialRoute: '/portfolio' })
    await r.router.isReady(); await r.router.push('/portfolio')
    useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha', ['a'])]])
    useSessionStore(r.pinia).sessions = new Map([['a', sess('a', { finished_turn_count: 4, read_up_to: 4 })]])
    useUIStore(r.pinia).setAppDataStatus('loaded')
    await flushPromises()
    window.__host.ctl.open('a', { tray: 'followups', followup: { id: 'f1', startTs: new Date(at(0)).getTime() / 1000, endTs: new Date(at(endMinute)).getTime() / 1000 } })
    await vi.waitFor(() => expect(dropdown()).not.toBe(null))
    await flushPromises()
  }
  it('goes to the latest turn with an action inside the period and opens the tray at the follow-up', async () => {
    await openAt(25) // the reply on turn 4 is after the period: the update on turn 3 is the latest action inside it
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 3'))
    expect(rowOf('f1').querySelector('[data-testid="fu-actions"]')).not.toBe(null)
    expect(rowOf('f1').classList.contains('pf-fur-marked')).toBe(true)
  })
  it('a period that holds the reply lands on turn 4', async () => {
    await openAt(60)
    await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 4'))
    expect(rowOf('f1').classList.contains('pf-fur-marked')).toBe(true)
  })
})
