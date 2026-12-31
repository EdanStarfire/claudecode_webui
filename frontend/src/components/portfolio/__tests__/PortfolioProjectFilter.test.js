import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { apiGet } from '@/utils/api'
import { COMPACT_QUERY } from '@/composables/usePortfolioCompact'
import { changedOptionsCount } from '@/utils/portfolioFilter'
import { projectLocation } from '@/utils/portfolioScope'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2716: the project is a filter of the options panel (no scope bar).
const routes = [
  { path: '/', name: 'home', component: { template: '<div />' } },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]
const sess = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, ...extra })
const P = (id, name, session_ids = [], order = 0) => ({ project_id: id, name, session_ids, order })

let errorSpy
beforeEach(() => {
  localStorage.clear()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
})
afterEach(() => {
  delete window.matchMedia
  expect(errorSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore()
})

async function setup({ width = 1200, path = '/portfolio', projects, sessions } = {}) {
  window.matchMedia = vi.fn().mockImplementation((q) => ({
    matches: q === COMPACT_QUERY && width < 768, media: q, addEventListener() {}, removeEventListener() {},
  }))
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: path })
  await r.router.isReady()
  await r.router.push(path)
  useProjectStore(r.pinia).projects = new Map((projects || [P('p1', 'Alpha', ['a']), P('p2', 'Beta', ['b'], 1), P('p3', 'Empty', [], 2)]).map((p) => [p.project_id, p]))
  useSessionStore(r.pinia).sessions = new Map((sessions || [sess('a'), sess('b')]).map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}
const openPanel = async (r) => { await fireEvent.click(r.getByTestId('portfolio-options-button')); await flushPromises() }
const rows = (r) => r.container.querySelectorAll('[data-testid="portfolio-session-row"]').length

describe('project filter (#2716)', () => {
  it('projectLocation builds the address', () => {
    expect(projectLocation(null)).toEqual({ path: '/portfolio', query: {} })
    expect(projectLocation('all')).toEqual({ path: '/portfolio', query: {} })
    expect(projectLocation('p1')).toEqual({ path: '/portfolio', query: { project: 'p1' } })
  })

  it('changedOptionsCount counts the project', () => {
    const d = { grouping: 'project', sort: 'activity', density: 'normal' }
    expect(changedOptionsCount({ ...d, project: true })).toBeGreaterThanOrEqual(1)
  })

  it('panel pick keeps the panel open, filters, and desktop summary removes it; Clear removes it', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.click(r.getByTestId('portfolio-project-select'))
    await fireEvent.click(r.getAllByRole('option')[2])
    await flushPromises()
    expect(r.router.currentRoute.value.query.project).toBe('p2')
    expect(r.queryByTestId('portfolio-options-panel')).toBeTruthy()
    expect(rows(r)).toBe(1)
    expect(r.getByTestId('portfolio-summary-project').textContent).toContain('Beta')
    await fireEvent.click(r.getByTestId('portfolio-summary-project-clear'))
    await flushPromises()
    expect(r.router.currentRoute.value.query.project).toBeUndefined()
    await r.router.push('/portfolio?project=p1')
    await fireEvent.update(r.getByTestId('portfolio-search-input'), 'a')
    await fireEvent.click(r.getByTestId('portfolio-summary-clear'))
    await flushPromises()
    expect(r.router.currentRoute.value.query.project).toBeUndefined()
    expect(r.getByTestId('portfolio-search-input').value).toBe('')
  })

  it('phone: chip, badge, removal keeps other filters; Clear removes everything', async () => {
    const r = await setup({ width: 390, path: '/portfolio?project=p1' })
    expect(r.getByTestId('portfolio-bar-project-chip').textContent).toContain('Alpha')
    expect(r.getByTestId('portfolio-options-badge').textContent).toBe('1')
    await openPanel(r)
    await fireEvent.update(r.getByTestId('portfolio-search-input'), 'a')
    await fireEvent.click(r.getByTestId('portfolio-bar-project-chip'))
    await flushPromises()
    expect(r.router.currentRoute.value.query.project).toBeUndefined()
    expect(r.getByTestId('portfolio-bar-search-chip')).toBeTruthy()
    expect(r.queryByTestId('portfolio-bar-project-chip')).toBeNull()
  })

  it('a project without sessions keeps the panel and the select usable; empty Portfolio too', async () => {
    const r = await setup({ path: '/portfolio?project=p3' })
    await openPanel(r)
    expect(r.getByTestId('portfolio-options-project')).toBeTruthy()
    expect(r.getByTestId('portfolio-project-select').getAttribute('aria-label')).toBe('Project filter: Empty')
    const e = await setup({ projects: [], sessions: [] })
    await fireEvent.click(e.getAllByTestId('portfolio-options-button').at(-1))
    expect(e.getAllByTestId('portfolio-options-project').length).toBeGreaterThan(0)
  })

  it('Esc closes the project list first, then the panel', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.click(r.getByTestId('portfolio-project-select'))
    expect(r.queryByTestId('portfolio-project-list')).toBeTruthy()
    await fireEvent.keyDown(document, { key: 'Escape' })
    expect(r.queryByTestId('portfolio-project-list')).toBeNull()
    expect(r.queryByTestId('portfolio-options-panel')).toBeTruthy()
    await fireEvent.keyDown(document, { key: 'Escape' })
    expect(r.queryByTestId('portfolio-options-panel')).toBeNull()
  })

  it('unknown project: notice takes no space otherwise and can be dismissed', async () => {
    const r = await setup({ path: '/portfolio?project=ghost' })
    expect(r.getByTestId('portfolio-notice')).toBeTruthy()
    await fireEvent.click(r.getByRole('button', { name: 'Dismiss notice' }))
    expect(r.queryByTestId('portfolio-notice')).toBeNull()
    expect(r.queryByTestId('portfolio-scope-bar')).toBeNull()
  })
})
