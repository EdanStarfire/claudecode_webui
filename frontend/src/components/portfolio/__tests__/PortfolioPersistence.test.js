import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { cleanup, render } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import PortfolioFooter from '@/components/portfolio/PortfolioFooter.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { createPortfolioTimeView } from '@/composables/usePortfolioTimeView'
import { readCollapse, readTimeSpan, collapseKeyExists } from '@/utils/portfolioPersist'
import { DAY_MS } from '@/utils/portfolioTimeline'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2452 (footer plural) and #2462 (collapse + time span persistence).
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]
const iso = (ms) => new Date(ms).toISOString()
const sess = (id) => ({ session_id: id, name: id, state: 'active', is_processing: false, last_activity_at: iso(Date.now() - 3600000), created_at: iso(Date.now() - 86400000) })
const P = (id, name, session_ids) => ({ project_id: id, name, session_ids, order: 0 })

let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
})
afterEach(() => { expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore() })

async function setup({ projects, sessions, loaded = true, existing = null }) {
  const r = existing ?? renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map(projects.map((p) => [p.project_id, p]))
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  if (loaded) useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}
const rows = (r) => [...r.container.querySelectorAll('[data-pf-row]')].map((el) => el.getAttribute('data-session-id') || `g:${el.getAttribute('data-group-key')}`)
const stored = () => JSON.parse(localStorage.getItem('webui-portfolio-collapse'))

describe('footer count (#2452)', () => {
  it.each([[0, '0 sessions'], [1, '1 session'], [2, '2 sessions']])('%i -> %s', (n, text) => {
    const { getByTestId } = render(PortfolioFooter, { props: { total: n, processing: 0 } })
    expect(getByTestId('portfolio-footer').textContent).toContain(`Portfolio · ${text} · 0 processing`)
  })
})

describe('group row label (#2452)', () => {
  it('a one-session group reads "1 session" in its aria-label', async () => {
    const r = await setup({ projects: [P('p1', 'Alpha', ['a']), P('p2', 'Beta', ['b', 'c'])], sessions: ['a', 'b', 'c'].map(sess) })
    expect(r.container.querySelector('[data-group-key="p:p1"]').getAttribute('aria-label')).toContain('Alpha, 1 session,')
    expect(r.container.querySelector('[data-group-key="p:p2"]').getAttribute('aria-label')).toContain('Beta, 2 sessions,')
  })
})

describe('collapse persistence (#2462)', () => {
  const data = () => ({ projects: [P('p1', 'Alpha', ['a', 'b']), P('p2', 'Beta', ['d'])], sessions: ['a', 'b', 'd'].map(sess) })

  it('a collapsed project is stored and survives leaving and returning, and a remount', async () => {
    const r = await setup(data())
    expect(rows(r)).toEqual(['g:p:p1', 'a', 'b', 'g:p:p2', 'd'])
    await fireEvent.click(r.container.querySelector('[data-group-key="p:p1"] button[aria-label^="Collapse"]'))
    await flushPromises()
    expect(rows(r)).toEqual(['g:p:p1', 'g:p:p2', 'd'])
    expect(stored().project).toEqual(['p:p1'])
    await r.router.push('/'); await flushPromises()
    await r.router.push('/portfolio'); await flushPromises()
    expect(rows(r)).toEqual(['g:p:p1', 'g:p:p2', 'd'])
    cleanup()
    const r2 = await setup(data())
    expect(rows(r2)).toEqual(['g:p:p1', 'g:p:p2', 'd'])
  })

  it('Expand all clears the stored state', async () => {
    localStorage.setItem('webui-portfolio-collapse', JSON.stringify({ project: ['p:p1'] }))
    const r = await setup(data())
    expect(rows(r)).toEqual(['g:p:p1', 'g:p:p2', 'd'])
    await fireEvent.click(r.getByTestId('portfolio-options-button')); await flushPromises()
    await fireEvent.click(r.getByTestId('portfolio-expand-all')); await flushPromises()
    expect(stored().project).toEqual([])
  })

  it('stale ids are pruned only after the app data loaded', async () => {
    localStorage.setItem('webui-portfolio-collapse', JSON.stringify({
      project: ['p:p1', 'p:gone', 's:ghost', 's:a', 'cg:p1:nope', 'bogus'], status: ['st:idle', 'st:nope'],
    }))
    const r = await setup({ ...data(), loaded: false, projects: [], sessions: [] })
    expect(stored().project).toHaveLength(6)
    await setup({ ...data(), existing: r })
    expect(stored().project).toEqual(['p:p1', 's:a'])
    expect(stored().status).toEqual(['st:idle'])
  })

  it('gg: keys are pruned only after the global groups store loaded (slow load keeps them) (#2551)', async () => {
    localStorage.setItem('webui-portfolio-collapse', JSON.stringify({ global: ['gg:g1', 'gg:none', 'gg:gone'] }))
    const r = await setup(data())
    expect(stored().global).toEqual(['gg:g1', 'gg:none', 'gg:gone'])
    useGlobalGroupsStore(r.pinia).setGroups([{ group_id: 'g1', name: 'A' }])
    await flushPromises()
    expect(stored().global).toEqual(['gg:g1', 'gg:none'])
  })

  it('collapseKeyExists handles gg: keys (#2551)', () => {
    const ctx = { projects: new Map(), sessions: new Map(), globalGroups: [{ group_id: 'g1' }], globalLoaded: true }
    expect(collapseKeyExists(ctx)('gg:g1')).toBe(true)
    expect(collapseKeyExists(ctx)('gg:none')).toBe(true)
    expect(collapseKeyExists(ctx)('gg:x')).toBe(false)
    expect(collapseKeyExists({ ...ctx, globalLoaded: false })('gg:x')).toBe(true)
  })

  it('a corrupt or invalid value falls back to expanded without errors', async () => {
    for (const bad of ['{not json', '[]', '{"project":"p:p1"}', '{"project":[1,null,"p:p1"]}']) {
      localStorage.setItem('webui-portfolio-collapse', bad)
      const sets = readCollapse()
      expect([...sets.status]).toEqual([])
      expect([...sets.project].every((k) => typeof k === 'string')).toBe(true)
    }
    localStorage.setItem('webui-portfolio-collapse', '{not json')
    const r = await setup(data())
    expect(rows(r)).toEqual(['g:p:p1', 'a', 'b', 'g:p:p2', 'd'])
  })

  it('collapseKeyExists knows each key shape', () => {
    const exists = collapseKeyExists({
      projects: new Map([['p1', {}]]), sessions: new Map([['s1', {}]]),
    })
    expect(['p:p1', 'p:__none__', 'st:idle', 's:s1', 'gg:none'].map(exists)).toEqual(Array(5).fill(true))
    // the retired project group keys (issue #2701) are pruned
    expect(['p:x', 'st:x', 's:x', 'cg:p1:g1', 'cg:p1:unassigned', 'cg:__none__', 'zz'].map(exists)).toEqual(Array(7).fill(false))
  })
})

describe('time span persistence (#2462)', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(() => vi.useRealTimers())

  it('a range button persists the span; a new view restores it pinned at now', async () => {
    const a = createPortfolioTimeView()
    a.setRange('1d')
    await flushPromises()
    expect(JSON.parse(localStorage.getItem('webui-portfolio-time'))).toEqual({ spanMs: DAY_MS, range: '1d' })
    const b = createPortfolioTimeView()
    expect(b.view.value).toMatchObject({ spanMs: DAY_MS, pinned: true, rightMs: null, activeRange: '1d' })
  })

  it('manual zoom stores the span without a range; panning stores nothing and returns pinned', async () => {
    const a = createPortfolioTimeView()
    a.setTrackPx(1000)
    a.zoomStep(1)
    await flushPromises()
    const saved = JSON.parse(localStorage.getItem('webui-portfolio-time'))
    expect(saved.range).toBeNull()
    a.pan(300)
    await flushPromises()
    expect(a.view.value.pinned).toBe(false)
    expect(JSON.parse(localStorage.getItem('webui-portfolio-time'))).toEqual(saved)
    const b = createPortfolioTimeView()
    expect(b.view.value).toMatchObject({ spanMs: saved.spanMs, pinned: true, rightMs: null, activeRange: null })
  })

  it('invalid values fall back to the default; out-of-range spans are clamped; a mismatching range key is dropped', () => {
    for (const bad of ['{x', 'null', '{"spanMs":"2d"}', '{"spanMs":null}', '[]']) {
      localStorage.setItem('webui-portfolio-time', bad)
      expect(readTimeSpan()).toBeNull()
    }
    localStorage.setItem('webui-portfolio-time', JSON.stringify({ spanMs: 1e15, range: '1d' }))
    expect(readTimeSpan()).toEqual({ spanMs: 90 * DAY_MS, range: null })
    localStorage.setItem('webui-portfolio-time', JSON.stringify({ spanMs: 14 * DAY_MS, range: 'bogus' }))
    expect(readTimeSpan()).toEqual({ spanMs: 14 * DAY_MS, range: null })
    expect(createPortfolioTimeView().view.value.spanMs).toBe(14 * DAY_MS)
  })

  it('blocked storage never throws', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    expect(() => createPortfolioTimeView().setRange('1w')).not.toThrow()
    await flushPromises()
    expect(readTimeSpan()).toBeNull()
    spy.mockRestore(); getSpy.mockRestore()
  })
})
