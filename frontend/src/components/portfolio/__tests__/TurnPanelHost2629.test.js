import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import TestTurnPanelHost from './helpers/TestTurnPanelHost.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'
import { __resetPortfolioPanelMode } from '@/composables/usePortfolioPanelMode'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
vi.mock('@/components/common/MarkdownView.vue', () => ({
  default: { props: ['content'], template: '<div class="md-stub" data-testid="md-stub">{{ content }}</div>' },
}))

// Issue #2629 (At a Glance AG1): the turn panel on a host that is not the Portfolio.
const stub = { template: '<div data-testid="other-page" />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/host', name: 'host', component: TestTurnPanelHost },
  { path: '/host2', name: 'host2', component: { components: { TestTurnPanelHost }, template: '<TestTurnPanelHost route-name="host2" />' } },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const T0 = Math.floor(Date.now() / 1000) - 10000
const turn = (n) => ({
  number: n, message_id: `m${n}`, status: 'done', started_at: T0 + n * 100, ended_at: T0 + n * 100 + 50, duration_s: 50, paused_s: 0,
  trigger: 'user', trigger_detail: null, ended_by: 'result', continued_in: null, segments: 1, unprompted_segments: 0,
  headline: { text: `Headline ${n}`, rule: 'short_message' }, final_message: { text: `Final message ${n}`, truncated: false, total_chars: 15 },
  pending_prompts: [], tool_calls: [], tool_calls_total: 0, tool_calls_truncated: false, links: [], resources: [],
})
const latest = 4
const turns = Object.fromEntries([1, 2, 3, 4].map((n) => [n, turn(n)]))
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (url.endsWith('/links')) return { links: [] }
    if (url.endsWith('/resources')) return { resources: [], total: 0, has_more: false }
    if (!url.includes('/turns')) return { server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] }
    const base = { history_id: 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') {
      return { ...base, turns: [4, 3, 2, 1].map((n) => { const t = turns[n]; return { number: n, message_id: t.message_id, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in, pending_kinds: [] } }) }
    }
    const n = (params.before ?? latest + 1) - 1
    return { ...base, turns: turns[n] ? [turns[n]] : [] }
  })
}

let errorSpy
beforeEach(() => {
  localStorage.clear(); __resetPortfolioPanelWidth(); __resetPortfolioPanelMode()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({})
  api.post.mockResolvedValue({}); api.put.mockResolvedValue({})
  installApi()
})
afterEach(() => { document.body.querySelectorAll('[data-testid="turn-panel-root"],.pf-menu').forEach((e) => e.remove()); expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore() })

const q = (sel) => document.querySelector(sel)
const tid = (id) => q(`[data-testid="${id}"]`)
const click = async (el) => { await fireEvent.click(el); await flushPromises() }
const key = async (k) => { await fireEvent.keyDown(document.activeElement || document.body, { key: k }); await flushPromises() }
const settle = async () => { await flushPromises(); await vi.waitFor(() => expect(tid('turn-panel')).not.toBe(null)); await flushPromises() }
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: new Date().toISOString(), finished_turn_count: 2, read_up_to: 1, ...extra })

async function setup(initial = '/host') {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: initial })
  await r.router.isReady(); await r.router.push(initial)
  const sStore = useSessionStore(r.pinia)
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: ['a'], order: 0 }]])
  sStore.sessions = new Map([['a', sess('a')]])
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  vi.spyOn(r.router, 'back').mockImplementation(() => { r.router.replace({ query: Object.fromEntries(Object.entries(r.router.currentRoute.value.query).filter(([k]) => !['panel', 'turn', 'run'].includes(k))) }) })
  return { ...r, sStore }
}

describe('turn panel on a non-Portfolio host (#2629)', () => {
  it('opens at the latest turn, keeps other query params, closes with Esc and returns focus to the opener', async () => {
    const r = await setup('/host?x=1')
    const btn = tid('host-open-a')
    btn.focus()
    await click(btn); await settle()
    expect(tid('turn-meta').textContent).toContain('Turn 4 of 4 (latest)')
    const qy = r.router.currentRoute.value.query
    expect(qy.panel).toBe('a'); expect(qy.x).toBe('1'); expect(qy.turn).toBeUndefined()
    await key('Escape')
    expect(tid('turn-panel')).toBe(null)
    expect(r.router.currentRoute.value.query.panel).toBeUndefined()
    expect(r.router.currentRoute.value.query.x).toBe('1')
    expect(document.activeElement).toBe(btn)
  })
  it('opens at a given turn and menu / reply work without Portfolio state', async () => {
    await setup()
    await click(tid('host-open-a-t2')); await settle()
    expect(tid('turn-meta').textContent).toContain('Turn 2 of 4')
    await click(tid('turn-menu'))
    expect(tid('portfolio-menu')).not.toBe(null)
    await key('Escape')
    expect(tid('portfolio-menu')).toBe(null)
    expect(tid('turn-panel')).not.toBe(null)
  })
  it('reload link with panel and turn restores it; an unknown session is dropped with a notice', async () => {
    const r = await setup('/host?panel=a&turn=3&x=1')
    await settle()
    expect(tid('turn-meta').textContent).toContain('Turn 3 of 4')
    await r.router.push('/host?panel=nope&x=1'); await flushPromises()
    expect(tid('turn-panel')).toBe(null)
    expect(r.router.currentRoute.value.query.panel).toBeUndefined()
    expect(r.router.currentRoute.value.query.x).toBe('1')
    expect(tid('portfolio-toasts')?.textContent ?? document.body.textContent).toContain('That session no longer exists')
  })
  it('Back (route without the params) closes the panel', async () => {
    const r = await setup()
    await click(tid('host-open-a')); await settle()
    await r.router.replace({ path: '/host' }); await flushPromises()
    expect(tid('turn-panel')).toBe(null)
  })
  it('read rule: the displayed session is registered while open and released on close and on leaving the page', async () => {
    const r = await setup()
    expect(r.sStore.displayedSessionId).toBe(null)
    await click(tid('host-open-a')); await settle()
    expect(r.sStore.displayedSessionId).toBe('a')
    expect(r.sStore.isUnreviewed('a')).toBe(false)
    await key('Escape')
    expect(r.sStore.displayedSessionId).toBe(null)
    await click(tid('host-open-a')); await settle()
    expect(r.sStore.displayedSessionId).toBe('a')
    await r.router.push('/'); await flushPromises()
    expect(tid('turn-panel')).toBe(null)
    expect(r.sStore.displayedSessionId).toBe(null)
    expect(r.sStore.isUnreviewed('a')).toBe(true)
  })
  it('Esc closes the host layer (inline form) before the panel; no Esc listener remains after leaving', async () => {
    const r = await setup()
    const add = vi.spyOn(document, 'addEventListener'); const rem = vi.spyOn(document, 'removeEventListener')
    await click(tid('host-open-a')); await settle()
    await click(tid('host-form-open'))
    expect(tid('host-form')).not.toBe(null)
    await key('Escape')
    expect(tid('host-form')).toBe(null)
    expect(tid('turn-panel')).not.toBe(null)
    await key('Escape')
    expect(tid('turn-panel')).toBe(null)
    await click(tid('host-open-a')); await settle()
    await r.router.push('/'); await flushPromises()
    const keydownAdds = add.mock.calls.filter((c) => c[0] === 'keydown').length
    const keydownRemoves = rem.mock.calls.filter((c) => c[0] === 'keydown').length
    expect(keydownRemoves).toBeGreaterThanOrEqual(keydownAdds)
    add.mockRestore(); rem.mockRestore()
  })
  it('focus goes to the fallback when the opener is gone', async () => {
    await setup()
    const btn = tid('host-removable')
    btn.focus()
    await click(btn); await settle()
    expect(tid('host-removable')).toBe(null)
    await click(tid('turn-close'))
    expect(document.activeElement).toBe(tid('host-fallback'))
  })
  it('host to host leaves no stale panel or registration', async () => {
    const r = await setup()
    await click(tid('host-open-a')); await settle()
    await r.router.push('/host2'); await flushPromises()
    expect(tid('turn-panel')).toBe(null)
    expect(r.sStore.displayedSessionId).toBe(null)
    await click(tid('host-open-a')); await settle()
    expect(r.router.currentRoute.value.query.panel).toBe('a')
    expect(r.sStore.displayedSessionId).toBe('a')
  })
  it('the displayed session being deleted closes the panel with a notice', async () => {
    const r = await setup()
    await click(tid('host-open-a')); await settle()
    r.sStore.sessions = new Map()
    await flushPromises()
    expect(tid('turn-panel')).toBe(null)
    expect(document.body.textContent).toContain('was deleted')
  })
  it('docked mode reserves the panel width on the host and releases it on close', async () => {
    const dw = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1440 })
    localStorage.setItem('webui-portfolio-panel-mode', 'split')
    localStorage.setItem('webui-portfolio-panel-w', '0.4')
    __resetPortfolioPanelMode(); __resetPortfolioPanelWidth()
    window.dispatchEvent(new Event('resize'))
    try {
      await setup()
      const root = tid('test-host')
      expect(root.style.paddingRight).toBe('')
      await click(tid('host-open-a')); await settle()
      expect(root.style.paddingRight).toMatch(/^\d+px$/)
      expect(root.style.position).toBe('relative')
      await key('Escape')
      expect(root.style.paddingRight).toBe('')
    } finally {
      if (dw) Object.defineProperty(document.documentElement, 'clientWidth', dw); else delete document.documentElement.clientWidth
      window.dispatchEvent(new Event('resize'))
    }
  })
})
