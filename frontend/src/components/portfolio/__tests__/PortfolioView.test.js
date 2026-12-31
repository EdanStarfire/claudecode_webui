import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Growing Portfolio smoke test (issue #2428, ground rule 7): later stages add their cases here.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]

let errorSpy
beforeEach(() => {
  localStorage.clear()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  expect(errorSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore()
})

const sess = (id, extra = {}) => ({ session_id: id, state: 'active', is_processing: false, ...extra })

async function setup({ path = '/portfolio', status = 'loaded', projects = [], sessions = [] } = {}) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: path })
  await r.router.isReady()
  await r.router.push(path)
  const pStore = useProjectStore(r.pinia)
  const sStore = useSessionStore(r.pinia)
  const ui = useUIStore(r.pinia)
  pStore.projects = new Map(projects.map((p) => [p.project_id, p]))
  sStore.sessions = new Map(sessions.map((s) => [s.session_id, s]))
  ui.setAppDataStatus(status)
  await flushPromises()
  return { ...r, pStore, sStore, ui }
}

const openPanel = (getByTestId) => fireEvent.click(getByTestId('portfolio-options-button'))
const P = (id, name, session_ids = [], order = 0) => ({ project_id: id, name, session_ids, order })

describe('PortfolioView', () => {
  it('renders the regions, footer counts and All scope', async () => {
    const { getByTestId, queryByTestId, container } = await setup({
      projects: [P('p1', 'Alpha', ['a', 'b']), P('p2', 'Beta', ['c'], 1)],
      sessions: [sess('a', { is_processing: true }), sess('b'), sess('c'), sess('loose')],
    })
    expect(queryByTestId('portfolio-scope-bar')).toBeNull()
    expect(container.textContent).not.toContain('› Portfolio')
    expect(getByTestId('portfolio-rows').getAttribute('role')).toBe('treegrid')
    expect(getByTestId('portfolio-footer').textContent.replace(/\s+/g, ' ').trim())
      .toBe('Portfolio · 4 sessions · 1 processing')
    await openPanel(getByTestId)
    expect(getByTestId('portfolio-project-select').textContent).toContain('All projects')
  })

  it('scopes to one project from ?project=', async () => {
    const { getByTestId } = await setup({
      path: '/portfolio?project=p1',
      projects: [P('p1', 'Alpha', ['a', 'b']), P('p2', 'Beta', ['c'], 1)],
      sessions: [sess('a'), sess('b'), sess('c')],
    })
    await openPanel(getByTestId)
    expect(getByTestId('portfolio-project-select').getAttribute('aria-label')).toBe('Project filter: Alpha')
    expect(getByTestId('portfolio-summary-project').textContent).toContain('Alpha')
    expect(getByTestId('portfolio-footer').textContent).toContain('Portfolio · 2 sessions · 0 processing')
  })

  it('footer and dropdown counts update live without reload (AC8/AC9)', async () => {
    const { getByTestId, sStore, pStore, getAllByRole } = await setup({
      projects: [P('p1', 'Alpha', ['a'])],
      sessions: [sess('a')],
    })
    expect(getByTestId('portfolio-footer').textContent).toContain('1 session ·')
    sStore.sessions = new Map([...sStore.sessions, ['n', sess('n', { is_processing: true })]])
    pStore.projects.get('p1').session_ids = ['a', 'n']
    await flushPromises()
    expect(getByTestId('portfolio-footer').textContent).toContain('Portfolio · 2 sessions · 1 processing')
    await openPanel(getByTestId)
    await fireEvent.click(getByTestId('portfolio-project-select'))
    const opts = getAllByRole('option').map((o) => o.textContent.replace(/\s+/g, ' ').trim())
    expect(opts).toEqual(['All projects 2', 'Alpha 2'])
  })

  describe('rows (P2, issue #2429)', () => {
    it('footer count equals the visible session rows incl. No project, hierarchy, cycle, orphan', async () => {
      const { getByTestId, container } = await setup({
        projects: [P('p1', 'Alpha', ['a']), P('p2', 'Beta', [], 1)],
        sessions: [
          sess('lead', { project_id: 'p1', is_overseer: true }),
          sess('kid', { project_id: 'p1', parent_overseer_id: 'lead', state: 'error' }),
          sess('c1', { project_id: 'p2', parent_overseer_id: 'c2' }),
          sess('c2', { project_id: 'p2', parent_overseer_id: 'c1', state: 'terminated' }),
          sess('orph', { project_id: 'p2', parent_overseer_id: 'lead' }),
          sess('loose', { project_id: 'gone', is_processing: true }),
        ],
      })
      const rows = container.querySelectorAll('[data-testid="portfolio-session-row"]')
      expect(rows.length).toBe(6)
      expect(getByTestId('portfolio-footer').textContent.replace(/\s+/g, ' ')).toContain('Portfolio · 6 sessions · 1 processing')
      expect(container.querySelector('[data-session-id="kid"]').getAttribute('aria-level')).toBe('3')
      expect(container.textContent).toContain('No project')
    })
  })

  describe('unknown / deleted project (D-E)', () => {
    it('falls back to All, rewrites the URL and shows a dismissible notice', async () => {
      const { getByTestId, router, queryByTestId, getByRole } = await setup({
        path: '/portfolio?project=ghost',
        projects: [P('p1', 'Alpha', ['a'])],
        sessions: [sess('a')],
      })
      expect(router.currentRoute.value.fullPath).toBe('/portfolio')
      expect(getByTestId('portfolio-notice').getAttribute('role')).toBe('status')
      expect(getByTestId('portfolio-notice').textContent).toContain('Project not found — showing all projects.')
      expect(getByTestId('portfolio-footer').textContent).toContain('1 session ·')
      await fireEvent.click(getByRole('button', { name: 'Dismiss notice' }))
      expect(queryByTestId('portfolio-notice')).toBeNull()
    })

    it('does not flash the notice or rewrite the URL while data is loading (cold load)', async () => {
      const { queryByTestId, router, ui, pStore } = await setup({
        path: '/portfolio?project=p1', status: 'loading',
      })
      expect(queryByTestId('portfolio-notice')).toBeNull()
      expect(router.currentRoute.value.query.project).toBe('p1')
      pStore.projects = new Map([['p1', P('p1', 'Alpha')]])
      ui.setAppDataStatus('loaded')
      await flushPromises()
      expect(queryByTestId('portfolio-notice')).toBeNull()
      expect(router.currentRoute.value.query.project).toBe('p1')
    })

    it('a project deleted while open falls back to All with the notice', async () => {
      const { queryByTestId, getByTestId, pStore, router } = await setup({
        path: '/portfolio?project=p1',
        projects: [P('p1', 'Alpha', ['a'])],
        sessions: [sess('a')],
      })
      expect(queryByTestId('portfolio-notice')).toBeNull()
      pStore.projects = new Map()
      await flushPromises()
      expect(getByTestId('portfolio-notice')).toBeTruthy()
      expect(router.currentRoute.value.fullPath).toBe('/portfolio')
    })

    it('a bad project typed while the page is open shows the notice', async () => {
      const { getByTestId, router } = await setup({
        path: '/portfolio?project=p1',
        projects: [P('p1', 'Alpha', ['a'])],
        sessions: [sess('a')],
      })
      await router.push({ path: '/portfolio', query: { project: 'ghost' } })
      await flushPromises()
      expect(getByTestId('portfolio-notice')).toBeTruthy()
      expect(router.currentRoute.value.fullPath).toBe('/portfolio')
    })

    it('picking a scope clears the notice', async () => {
      const { getByTestId, queryByTestId, router } = await setup({
        path: '/portfolio?project=ghost',
        projects: [P('p1', 'Alpha', ['a'])],
        sessions: [sess('a')],
      })
      expect(getByTestId('portfolio-notice')).toBeTruthy()
      await router.push({ path: '/portfolio', query: { project: 'p1' } })
      await flushPromises()
      expect(queryByTestId('portfolio-notice')).toBeNull()
    })
  })

  describe('empty and loading states (AC11)', () => {
    it('loading', async () => {
      const { getByTestId } = await setup({ status: 'loading' })
      expect(getByTestId('portfolio-timeline').textContent).toContain('Loading projects…')
      expect(getByTestId('portfolio-footer').textContent).toContain('Portfolio · 0 sessions · 0 processing')
    })
    it('failed', async () => {
      const { getByTestId } = await setup({ status: 'failed' })
      expect(getByTestId('portfolio-timeline').textContent).toContain('Projects could not be loaded.')
    })
    it('no projects', async () => {
      const { getByTestId, getByRole, getAllByRole } = await setup()
      expect(getByTestId('portfolio-timeline').textContent)
        .toContain('No projects yet. Use New project in the options menu to create one.')
      await fireEvent.click(getByTestId('portfolio-options-button'))
      await fireEvent.click(getByRole('button', { name: /Project filter/ }))
      expect(getAllByRole('option').map((o) => o.textContent.replace(/\s+/g, ' ').trim())).toEqual(['All projects 0'])
    })
    it('#2715: the control bar and the options panel are available when empty; New project opens the dialog', async () => {
      const { getByTestId, queryByTestId, ui } = await setup()
      expect(getByTestId('portfolio-control-bar')).toBeTruthy()
      await fireEvent.click(getByTestId('portfolio-options-button'))
      expect(queryByTestId('portfolio-action-browse-deleted')).toBeNull()
      await fireEvent.click(getByTestId('portfolio-action-new-project'))
      await flushPromises()
      expect(ui.activeModal).toBe('create-project')
    })
    it('#2715: a project without sessions offers Browse deleted sessions for that project', async () => {
      const { getByTestId, ui } = await setup({ path: '/portfolio?project=p1', projects: [P('p1', 'Alpha')] })
      await fireEvent.click(getByTestId('portfolio-options-button'))
      await fireEvent.click(getByTestId('portfolio-action-browse-deleted'))
      await flushPromises()
      expect(ui.activeModal).toBe('deleted-agents')
      expect(ui.modalData.project.project_id).toBe('p1')
    })
    it('project with no sessions', async () => {
      const { getByTestId } = await setup({ path: '/portfolio?project=p1', projects: [P('p1', 'Alpha')] })
      expect(getByTestId('portfolio-timeline').textContent).toContain('No sessions in Alpha yet.')
    })
    it('all projects with no sessions', async () => {
      const { getByTestId } = await setup({ projects: [P('p1', 'Alpha')] })
      expect(getByTestId('portfolio-timeline').textContent).toContain('No sessions in all projects yet.')
    })
  })

  // Issue #2437: history rebuild indicator + silent refresh.
  describe('history rebuild (issue #2437)', () => {
    const rb = (o = {}) => ({ state: 'running', sessions_total: 12, sessions_done: 3, sessions_unrebuildable: 0, generation: 1, ...o })
    const res = (history_rebuild) => ({
      server_time: Date.now() / 1000, since: 1, until: 2, history_rebuild,
      sessions: [{ session_id: 'a', created_at: 100, first_seen_at: 100, has_lifecycle_rows: true, stints: [] }],
    })

    it('shows running counts, preserves scroll/focus/selection across a refresh, then clears when idle', async () => {
      apiGet.mockResolvedValue(res(rb()))
      const { getByTestId, queryByTestId, container } = await setup({
        projects: [P('p1', 'Alpha', ['a', 'b'])], sessions: [sess('a'), sess('b')],
      })
      await flushPromises()
      expect(getByTestId('portfolio-history-rebuild').textContent.trim()).toBe('Rebuilding history… 3 of 12')
      const stints = usePortfolioStintsStore()
      const grid = container.querySelector('.pf-grid')
      grid.scrollTop = 37
      grid.scrollLeft = 91
      const focusable = container.querySelector('[data-testid="portfolio-session-row"]')
      focusable.setAttribute('tabindex', '0')
      focusable.focus()
      const selectedBefore = [...container.querySelectorAll('[data-selected="true"]')].map((e) => e.getAttribute('data-session-id'))
      const statuses = []
      const stop = stints.$subscribe(() => statuses.push(stints.status))
      apiGet.mockResolvedValue(res(rb({ generation: 2, sessions_done: 7 })))
      await stints.refresh()
      await flushPromises()
      expect(getByTestId('portfolio-history-rebuild').textContent.trim()).toBe('Rebuilding history… 7 of 12')
      expect(statuses).not.toContain('loading')
      expect(container.querySelector('.pf-grid')).toBe(grid)
      expect(grid.scrollTop).toBe(37)
      expect(grid.scrollLeft).toBe(91)
      expect(document.activeElement).toBe(focusable)
      expect([...container.querySelectorAll('[data-selected="true"]')].map((e) => e.getAttribute('data-session-id'))).toEqual(selectedBefore)
      apiGet.mockResolvedValue(res({ state: 'idle', sessions_total: 12, sessions_done: 12, generation: 3 }))
      await stints.refresh()
      await flushPromises()
      stop()
      expect(queryByTestId('portfolio-history-rebuild')).toBeNull()
      expect(grid.scrollTop).toBe(37)
    })

    it('coexists with the 413 notice', async () => {
      apiGet.mockImplementation(async (url, o) => {
        if (o.params.since < Date.now() / 1000 - 10 * 86400) throw Object.assign(new Error('x'), { status: 413, data: { detail: { code: 'response_too_large' } } })
        return res(rb())
      })
      const { getByTestId } = await setup({ projects: [P('p1', 'Alpha', ['a'])], sessions: [sess('a')] })
      await flushPromises()
      expect(getByTestId('portfolio-stints-notice').textContent).toContain('Too many stints')
      expect(getByTestId('portfolio-history-rebuild').textContent).toContain('Rebuilding history')
    })

    it('an old backend without the field never shows the indicator', async () => {
      apiGet.mockResolvedValue({ ...res(undefined), history_rebuild: undefined })
      const { queryByTestId } = await setup({ projects: [P('p1', 'Alpha', ['a'])], sessions: [sess('a')] })
      await flushPromises()
      expect(queryByTestId('portfolio-history-rebuild')).toBeNull()
    })
  })
})
