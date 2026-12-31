import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { apiGet } from '@/utils/api'
import { STATUS_FILTERS } from '@/utils/portfolioFilter'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2440 (Portfolio P7): view options through the real page.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({
  session_id: id, name: id, state: 'active', is_processing: false, last_activity_at: iso(Date.now() - 3600000), ...extra,
})
const P = (id, name, session_ids = []) => ({ project_id: id, name, session_ids, order: 0 })

let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
})
afterEach(() => {
  expect(errorSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore()
})

async function setup({ width = null } = {}) {
  if (width !== null) {
    window.matchMedia = vi.fn().mockImplementation((q) => ({
      matches: (q === '(max-width: 600px)' && width <= 600) || (q === '(max-width: 767.98px)' && width < 768), media: q, addEventListener() {}, removeEventListener() {},
    }))
  }
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([
    ['p1', P('p1', 'Alpha', ['alice', 'bob'])], ['p2', P('p2', 'Beta', ['dave'])],
  ])
  const list = [
    sess('alice', { name: 'Zed', created_at: iso(Date.now() - 3 * 86400000) }),
    sess('bob', { name: 'Amy', state: 'paused', parent_overseer_id: 'alice', created_at: iso(Date.now() - 2 * 86400000) }),
    sess('dave', { name: 'Dan', state: 'error', created_at: iso(Date.now() - 86400000) }),
  ]
  useSessionStore(r.pinia).sessions = new Map(list.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}
const ids = (r) => [...r.container.querySelectorAll('[data-pf-row]')].map((el) => el.getAttribute('data-session-id') || `g:${el.getAttribute('data-group-key')}`)
const openPanel = async (r) => { await fireEvent.click(r.getByTestId('portfolio-options-button')); await flushPromises() }
const pick = async (r, name, key) => { await fireEvent.click(r.getByTestId(`portfolio-view-${name}-${key}`)); await flushPromises() }

describe('View section', () => {
  it('has three labelled radiogroups with one checked each; picking keeps the panel open and persists', async () => {
    const r = await setup()
    await openPanel(r)
    for (const n of ['Group', 'Sort', 'Density']) expect(r.getByRole('radiogroup', { name: n })).toBeTruthy()
    expect(r.getByTestId('portfolio-view-group').querySelectorAll('input:checked')).toHaveLength(1)
    await pick(r, 'group', 'status')
    expect(r.getByTestId('portfolio-options-panel')).toBeTruthy()
    expect(r.getByTestId('portfolio-view-group-status').checked).toBe(true)
    expect(localStorage.getItem('webui-portfolio-group')).toBe('status')
    expect(r.getByTestId('portfolio-scope-summary').textContent).toContain('by status')
  })
  it('sits after Status (and the global group filter) and before Key', async () => {
    const r = await setup()
    await openPanel(r)
    const order = [...r.getByTestId('portfolio-options-panel').querySelectorAll('section')].map((s) => s.getAttribute('data-testid'))
    expect(order).not.toContain('portfolio-options-groups') // the project group section is retired (#2701)
    expect(order.indexOf('portfolio-options-global-groups')).toBe(order.indexOf('portfolio-options-status') + 1) // no global groups in this setup: the filter section is hidden
    expect(order.indexOf('portfolio-options-view')).toBe(order.indexOf('portfolio-options-global-groups') + 1)
    expect(order.indexOf('portfolio-options-view')).toBeLessThan(order.indexOf('portfolio-options-key'))
  })
})

describe('grouping through the page', () => {
  it('status: groups in the fixed order, flat rows, no project path', async () => {
    const r = await setup()
    await openPanel(r)
    await pick(r, 'group', 'status')
    expect(ids(r)).toEqual(['g:st:error', 'dave', 'g:st:paused', 'bob', 'g:st:idle', 'alice'])
    expect(r.container.querySelector('[data-session-id="bob"]').getAttribute('aria-level')).toBe('2')
    expect(r.container.querySelector('[data-group-key="st:idle"] .pf-group-cwd')).toBeNull()
    expect(r.container.querySelectorAll('[data-testid="portfolio-caret"]')).toHaveLength(3)
  })
  it('none: no group rows and hierarchy kept; the retired custom grouping is not offered', async () => {
    const r = await setup()
    await openPanel(r)
    expect(r.queryByTestId('portfolio-view-group-custom')).toBeNull()
    await pick(r, 'group', 'none')
    expect(ids(r)).toEqual(['alice', 'bob', 'dave'])
    expect(r.container.querySelector('[data-session-id="alice"]').getAttribute('aria-level')).toBe('1')
    expect(r.container.querySelector('[data-session-id="bob"]').getAttribute('aria-level')).toBe('2')
  })
  it('sort: Name A to Z, independent of the overview sort', async () => {
    const r = await setup()
    useUIStore(r.pinia).setAgentSort('creation')
    await openPanel(r)
    await pick(r, 'group', 'none')
    await pick(r, 'sort', 'name')
    expect(ids(r).filter((x) => x !== 'bob')).toEqual(['dave', 'alice'].sort((a, b) => (a === 'dave' ? -1 : 1)))
    expect(useUIStore(r.pinia).agentSort).toBe('creation')
  })
  it('sort direction toggle (#2506): label follows key and direction, flips the order, persists', async () => {
    const r = await setup()
    await openPanel(r)
    await pick(r, 'group', 'none')
    await pick(r, 'sort', 'name')
    const btn = () => r.getByTestId('portfolio-sort-direction')
    expect(btn().getAttribute('aria-pressed')).toBe('false')
    expect(btn().textContent).toContain('A to Z')
    await fireEvent.click(btn())
    await flushPromises()
    expect(btn().getAttribute('aria-pressed')).toBe('true')
    expect(btn().textContent).toContain('Z to A')
    expect(btn().getAttribute('aria-label')).toBe('Sort direction: Z to A. Activate to reverse.')
    expect(ids(r).filter((x) => x !== 'bob')).toEqual(['alice', 'dave'])
    expect(localStorage.getItem('webui-portfolio-sort-dir')).toBe('reverse')
    await pick(r, 'sort', 'activity')
    expect(btn().textContent).toContain('oldest first')
    await fireEvent.click(btn())
    await flushPromises()
    expect(btn().getAttribute('aria-pressed')).toBe('false')
    expect(btn().textContent).toContain('newest first')
  })
  it('compact density sets the 26 px row height and survives a reload', async () => {
    const r = await setup()
    await openPanel(r)
    await pick(r, 'density', 'compact')
    expect(r.getByTestId('portfolio-rows').style.getPropertyValue('--pf-row-h')).toBe('26px')
    expect(localStorage.getItem('webui-portfolio-density')).toBe('compact')
  })
})

describe('collapse all / expand all and instance scope', () => {
  it('collapse all collapses groups and parents; expand all restores; state survives leaving the page (#2462)', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.click(r.getByTestId('portfolio-collapse-all'))
    await flushPromises()
    expect(ids(r)).toEqual(['g:p:p1', 'g:p:p2'])
    await fireEvent.click(r.getByTestId('portfolio-expand-all'))
    await flushPromises()
    expect(ids(r)).toEqual(['g:p:p1', 'alice', 'bob', 'g:p:p2', 'dave'])
    await fireEvent.click(r.getByTestId('portfolio-collapse-all'))
    await flushPromises()
    await r.router.push('/')
    await flushPromises()
    await r.router.push('/portfolio')
    await flushPromises()
    expect(ids(r)).toEqual(['g:p:p1', 'g:p:p2'])
  })
  it('collapse state is kept per grouping', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.click(r.getByTestId('portfolio-collapse-all'))
    await pick(r, 'group', 'status')
    expect(ids(r)).toContain('dave')
    await pick(r, 'group', 'project')
    expect(ids(r)).toEqual(['g:p:p1', 'g:p:p2'])
  })
})

describe('phone time range', () => {
  it('<= 600 px: range buttons are in the panel only (once), zoom and Now stay in the bar', async () => {
    const r = await setup({ width: 390 })
    expect(r.container.querySelector('[data-testid="portfolio-range-1w"]')).toBeNull()
    expect(r.getByTestId('portfolio-zoom-group')).toBeTruthy()
    await openPanel(r)
    expect(r.getByTestId('portfolio-options-time-range')).toBeTruthy()
    expect(r.container.querySelectorAll('[data-testid="portfolio-range-1w"]')).toHaveLength(1)
    await fireEvent.click(r.getByTestId('portfolio-range-1w'))
    expect(r.getByTestId('portfolio-range-1w').getAttribute('aria-pressed')).toBe('true')
  })
  it('wider: range buttons in the bar, no Time range section', async () => {
    const r = await setup({ width: 1440 })
    await openPanel(r)
    expect(r.container.querySelectorAll('[data-testid="portfolio-range-1w"]')).toHaveLength(1)
    expect(r.container.querySelector('[data-testid="portfolio-options-time-range"]')).toBeNull()
  })
})
