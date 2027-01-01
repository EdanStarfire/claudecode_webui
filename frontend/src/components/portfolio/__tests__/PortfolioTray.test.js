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
import PortfolioTrayDropdown from '../PortfolioTrayDropdown.vue'
import { usePortfolioTrayStore } from '@/stores/portfolioTray'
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
let listRes = []
let listLinks = []
let latest
const turn = (n, extra = {}) => ({
  number: n, message_id: `m${n}`, status: 'done', started_at: T0 + n * 100, ended_at: T0 + n * 100 + 50, duration_s: 50, paused_s: 0,
  trigger: 'user', trigger_detail: null, ended_by: 'result', continued_in: null, segments: 1, unprompted_segments: 0,
  headline: { text: `Headline ${n}`, rule: 'short_message' }, final_message: { text: `Final message ${n}`, truncated: false, total_chars: 15 },
  pending_prompts: [], tool_calls: [], tool_calls_total: 0, tool_calls_truncated: false, links: [], resources: [], ...extra,
})
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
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
  api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
  api.post.mockResolvedValue({}); api.put.mockResolvedValue({})
  latest = 4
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


const TS = 1766000000
const grp = (id, name, n = 1, extra = {}) => {
  const versions = Array.from({ length: n }, (_, i) => ({ resource_id: n === 1 ? id : `${id}${n - i}`, title: name, original_name: `${name.toLowerCase().replace(/\s+/g, '-')}.md`, format: 'md', mime_type: 'text/markdown', version_number: n - i, timestamp: TS + (n - i) * 60 }))
  return { ...versions[0], ...extra, version_count: n, ...(n > 1 ? { versions } : {}) }
}
const link = (label, url = `https://x.example/${label}`) => ({ label, url, registered_at: 'a', first_registered_at: 'a' })
const trayBtn = (k) => tid(`tray-${k}`)
const filter = () => tid('tray-filter')
const type = async (v) => { await fireEvent.update(filter(), v); await flushPromises() }

describe('tray row', () => {
  it('shows counts on every turn, only the non-empty button, nothing without items', async () => {
    listRes = [grp('r1', 'Plan'), grp('r2', 'Notes', 2)]
    listLinks = [link('Docs')]
    await setup(); await openRow('a')
    expect(trayBtn('resources').textContent).toContain('2')
    expect(trayBtn('links').textContent).toContain('1')
    expect(trayBtn('resources').getAttribute('aria-label')).toBe('Resources, 2 items')
    expect(trayBtn('resources').getAttribute('aria-haspopup')).toBe('dialog')
    expect(tid('turn-tray').getAttribute('role')).toBe('toolbar')
    await click(tid('turn-older')); await vi.waitFor(() => expect(tid('turn-meta').textContent).toContain('Turn 3'))
    expect(trayBtn('resources')).not.toBe(null)
    await key('Escape')
    listLinks = []
    await openRow('a')
    expect(trayBtn('links')).toBe(null)
    expect(trayBtn('resources')).not.toBe(null)
  })
  it('is absent when the session has nothing', async () => {
    await setup(); await openRow('a')
    expect(tid('turn-tray')).toBe(null)
    expect(tid('turn-tray-hint')).toBe(null)
  })
  it('a turn without items shows no hint and the tray buttons still open the lists', async () => {
    listRes = [grp('r1', 'Plan')]
    await setup(); await openRow('a')
    expect(tid('turn-tray-hint')).toBe(null)
    expect(tid('turn-panel')?.textContent ?? document.body.textContent).not.toContain('Nothing registered in this turn')
    await click(trayBtn('resources'))
    expect(tid('tray-dropdown')).not.toBe(null)
  })
})

describe('tray dropdown', () => {
  beforeEach(() => { listRes = [grp('r1', 'Install guide'), grp('r2', 'Notes', 2), grp('r3', 'Roadmap')]; listLinks = [link('Docs'), link('Issue 42')] })
  it('opens inside the body wrapper as a named dialog with the filter focused; Esc closes it first and focus returns to the button', async () => {
    await setup(); await openRow('a')
    await click(trayBtn('resources'))
    const dd = tid('tray-dropdown')
    expect(dd.getAttribute('role')).toBe('dialog')
    expect(dd.getAttribute('aria-label')).toBe('Resources, 3 items')
    expect(dd.closest('.pf-tp-bodywrap')).not.toBe(null)
    expect(dd.hasAttribute('data-no-step')).toBe(true)
    expect(trayBtn('resources').getAttribute('aria-expanded')).toBe('true')
    expect(trayBtn('resources').getAttribute('aria-controls')).toBe(dd.id)
    await vi.waitFor(() => expect(document.activeElement).toBe(filter()))
    await key('Escape')
    expect(tid('tray-dropdown')).toBe(null)
    expect(panel()).not.toBe(null)
    expect(document.activeElement).toBe(trayBtn('resources'))
    await key('Escape')
    expect(panel()).toBe(null)
  })
  it('lists files newest first with a text "this turn" tag and links by label and URL', async () => {
    turns[4] = turn(4, { resources: [{ ...grp('r2', 'Notes', 2).versions[1], version_count: 2, marker: 'v1' }] })
    await setup(); await openRow('a')
    await click(trayBtn('resources'))
    const rows = qa('[data-testid="tray-dropdown"] > ul > li [data-testid="resource-row"]')
    expect(rows.length).toBe(3)
    const tags = rows.map((x) => !!x.querySelector('[data-testid="row-this-turn"]'))
    expect(tags).toEqual([false, true, false]) // any version registered in the turn tags the file
    await click(trayBtn('links'))
    expect(qa('[data-testid="tray-dropdown"] [data-testid="link-row"]')).toHaveLength(2)
    await type('issue')
    expect(qa('[data-testid="tray-dropdown"] [data-testid="link-row"]')).toHaveLength(1)
    await type('x.example/doc')
    expect(qa('[data-testid="tray-dropdown"] [data-testid="link-row"]')).toHaveLength(1)
  })
  it('filter: title and file name, case-insensitive, empty result message, focus kept, count announced after a debounce', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await setup(); await openRow('a')
    await vi.advanceTimersByTimeAsync(50)
    await click(trayBtn('resources'))
    await type('NOTES')
    expect(qa('[data-testid="tray-dropdown"] > ul > li')).toHaveLength(1)
    expect(document.activeElement).toBe(filter())
    expect(tid('tray-count-live').textContent).toBe('')
    await vi.advanceTimersByTimeAsync(350)
    expect(tid('tray-count-live').textContent).toBe('1 of 3 resources')
    await type('install-guide.md')
    expect(qa('[data-testid="tray-dropdown"] > ul > li')).toHaveLength(1)
    await type('zzz')
    expect(tid('tray-empty').textContent).toContain('Nothing matches')
    vi.useRealTimers()
  })
  it('arrow keys and End inside the filter do not step turns', async () => {
    const r = await setup(); await openRow('a')
    await click(trayBtn('resources'))
    await key('ArrowLeft', filter()); await key('End', filter())
    expect(tid('turn-meta').textContent).toContain('Turn 4 of 4')
    expect(r.router.currentRoute.value.query.turn).toBeUndefined()
  })
  it('a resource registered while it is open appears without reopening', async () => {
    const r = await setup(); await openRow('a')
    await click(trayBtn('resources'))
    usePortfolioTrayStore(r.pinia).onResourceRegistered('a', { resource_id: 'new1', title: 'Fresh', original_name: 'fresh.md', timestamp: TS + 999 })
    await flushPromises()
    expect(qa('[data-testid="tray-dropdown"] > ul > li')).toHaveLength(4)
    expect(trayBtn('resources').textContent).toContain('4')
  })
  it('clears the session data when the panel closes', async () => {
    const r = await setup(); await openRow('a')
    const tray = usePortfolioTrayStore(r.pinia)
    expect(tray.entryOf('session:a')).not.toBe(null)
    await key('Escape')
    expect(panel()).toBe(null)
    expect(tray.entryOf('session:a')).toBe(null)
  })
})

describe('row menu entry', () => {
  beforeEach(() => { listRes = [grp('r1', 'Install guide'), grp('r2', 'Notes', 2)]; listLinks = [link('Docs')] })
  it('shows "Resources and links (N)" once the count is fetched on open and opens the tray with the filter focused', async () => {
    await setup()
    await click(tid('portfolio-menu-button', row('a')))
    await vi.waitFor(() => expect(tid('portfolio-menu-item-resources-links')).not.toBe(null))
    expect(tid('portfolio-menu-item-resources-links').textContent).toContain('Resources and links (3)') // 2 files + 1 link
    await click(tid('portfolio-menu-item-resources-links'))
    await settle()
    await vi.waitFor(() => expect(tid('tray-dropdown')).not.toBe(null))
    await vi.waitFor(() => expect(document.activeElement).toBe(filter()))
  })
  it('opens the tray also when the panel is already open for that session', async () => {
    await setup(); await openRow('a')
    expect(tid('tray-dropdown')).toBe(null)
    const r2 = tid('portfolio-menu-button', row('a'))
    await click(r2)
    await vi.waitFor(() => expect(tid('portfolio-menu-item-resources-links')).not.toBe(null))
    await click(tid('portfolio-menu-item-resources-links'))
    await vi.waitFor(() => expect(tid('tray-dropdown')).not.toBe(null))
    await vi.waitFor(() => expect(document.activeElement).toBe(filter()))
  })
  it('is hidden when the session has no resources or links', async () => {
    listRes = []; listLinks = []
    await setup()
    await click(tid('portfolio-menu-button', row('a')))
    await vi.waitFor(() => expect(apiGet.mock.calls.some(([u]) => u.endsWith('/links'))).toBe(true))
    await flushPromises()
    expect(tid('portfolio-menu-item-resources-links')).toBe(null)
    expect(tid('portfolio-menu-item-show-turn')).not.toBe(null)
  })
})

describe('archived run', () => {
  it('lists resources only, read-only (no links button, delete or add to chat), from the explicit archive URL', async () => {
    const r = renderWithStores(PortfolioTrayDropdown, { props: { kind: 'resources', entryKey: 'archive:p1:a:ar1', sessionId: 'a', archive: { projectId: 'p1', archiveId: 'ar1' } } })
    const tray = usePortfolioTrayStore(r.pinia)
    apiGet.mockImplementation(async (url) => ({ resources: [grp('r9', 'Old report')], total: 1, has_more: false }))
    await tray.load('a', { projectId: 'p1', archiveId: 'ar1' })
    await flushPromises()
    expect(apiGet.mock.calls.at(-1)[0]).toBe('/api/projects/p1/archives/a/ar1/resources')
    expect(apiGet.mock.calls.every(([u]) => !u.endsWith('/links'))).toBe(true)
    expect(tid('row-delete')).toBe(null)
    expect(tid('row-add')).toBe(null)
    expect(tid('row-download').getAttribute('href')).toContain('/api/projects/p1/archives/a/ar1/resources/r9')
    expect(tid('row-open-name')).not.toBe(null)
  })
})
