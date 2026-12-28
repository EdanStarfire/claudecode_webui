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

import { COMPACT_QUERY } from '@/composables/usePortfolioCompact'
import { changedOptionsCount } from '@/utils/portfolioFilter'
import menuSrc from '../PortfolioMenu.vue?raw'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2612: the compact phone controls (viewport < 768 px) through the real page.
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

async function setup({ width = 390 } = {}) {
  window.matchMedia = vi.fn().mockImplementation((q) => ({
    matches: (q === COMPACT_QUERY && width < 768) || (q === '(max-width: 600px)' && width <= 600), media: q, addEventListener() {}, removeEventListener() {},
  }))
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  const kan = { kanban_groups: [{ group_id: 'g1', name: 'Next' }], kanban_group_assignments: { alice: 'g1' } }
  useProjectStore(r.pinia).projects = new Map([
    ['p1', { ...P('p1', 'Alpha', ['alice', 'bob']), ...kan }], ['p2', P('p2', 'Beta', ['dave'])],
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

afterEach(() => { delete window.matchMedia })
const openPanel = async (r) => { await fireEvent.click(r.getByTestId('portfolio-options-button')); await flushPromises() }
const badge = (r) => r.queryByTestId('portfolio-options-badge')?.textContent

describe('control bar (AC1, AC2, T1)', () => {
  it('phone: no state chips, "All sessions · N", the zoom shows the range key', async () => {
    const r = await setup()
    expect(r.queryByTestId('portfolio-status-counts')).toBeNull()
    expect(r.getByTestId('portfolio-bar-all').textContent).toContain('All sessions')
    expect(r.getByTestId('portfolio-bar-all').textContent).toContain('3')
    expect(r.getByTestId('portfolio-range-key').textContent).toBe('2w')
    expect(r.queryByTestId('portfolio-range-group')).toBeNull()
    expect(r.getByTestId('portfolio-range-text').classList.contains('pf-range-sr')).toBe(true)
  })
  it('one removable chip per active status and search; a zero-count status stays until cleared', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.click(r.getByTestId('portfolio-status-quiet'))
    const chip = r.getByTestId('portfolio-bar-status-chip')
    expect(chip.getAttribute('aria-label')).toBe('Status filter: Quiet over 5 days, 0 sessions. Clear')
    expect(r.queryByTestId('portfolio-bar-all')).toBeNull()
    await fireEvent.update(r.getByTestId('portfolio-search-input'), 'al')
    expect(r.getByTestId('portfolio-bar-search-chip').getAttribute('aria-label')).toBe('Search: al. Clear')
    await fireEvent.click(chip)
    expect(r.queryByTestId('portfolio-bar-status-chip')).toBeNull()
    await fireEvent.click(r.getByTestId('portfolio-bar-search-chip'))
    expect(r.getByTestId('portfolio-bar-all')).toBeTruthy()
  })
  it('desktop keeps the state chips and the summary line', async () => {
    const r = await setup({ width: 1024 })
    expect(r.getByTestId('portfolio-status-counts')).toBeTruthy()
    expect(r.queryByTestId('portfolio-bar-summary')).toBeNull()
    expect(r.getByTestId('portfolio-range-group')).toBeTruthy()
  })
})

describe('options badge (AC3, T3)', () => {
  it('counts every non-default option and filter, with an accessible name', async () => {
    const r = await setup()
    expect(badge(r)).toBeUndefined()
    expect(r.getByTestId('portfolio-options-button').getAttribute('aria-label')).toBe('Options')
    await openPanel(r)
    await fireEvent.update(r.getByTestId('portfolio-view-sort-select'), 'name')
    expect(badge(r)).toBe('1')
    await fireEvent.click(r.getByTestId('portfolio-sort-direction'))
    await fireEvent.click(r.getByTestId('portfolio-view-density-compact'))
    expect(badge(r)).toBe('3')
    expect(r.getByTestId('portfolio-options-button').getAttribute('aria-label')).toBe('Options, 3 changed')
    await fireEvent.update(r.getByTestId('portfolio-view-sort-select'), 'created')
    await fireEvent.click(r.getByTestId('portfolio-sort-direction'))
    await fireEvent.click(r.getByTestId('portfolio-view-density-normal'))
    expect(badge(r)).toBeUndefined()
  })
  it('the helper counts search, status, groups, grouping, sort, direction, density and range', () => {
    const d = { grouping: 'project', sort: 'created', density: 'normal', range: '2w' }
    expect(changedOptionsCount(d)).toBe(0)
    expect(changedOptionsCount({ ...d, query: ' x ', status: 'idle', groups: 2, globalGroups: 1, grouping: 'status', sort: 'name', sortReversed: true, density: 'compact', range: '1d' })).toBe(10)
    expect(changedOptionsCount({ ...d, range: undefined })).toBe(0)
  })
})

describe('compact panel (AC4, AC5, T2)', () => {
  it('status is a pill grid without the All pill; Clear filter appears with an active status; zero counts stay selectable', async () => {
    const r = await setup()
    await openPanel(r)
    expect(r.queryByTestId('portfolio-status-all')).toBeNull()
    expect(r.queryByTestId('portfolio-clear-all')).toBeNull()
    expect(r.queryByTestId('portfolio-status-clear')).toBeNull()
    for (const f of STATUS_FILTERS) expect(r.getByTestId(`portfolio-status-${f.key}`)).toBeTruthy()
    expect(r.getByTestId('portfolio-status-error').classList.contains('pf-opt-zero')).toBe(false)
    expect(r.getByTestId('portfolio-status-stopped').classList.contains('pf-opt-zero')).toBe(true)
    await fireEvent.click(r.getByTestId('portfolio-status-stopped'))
    expect(r.getByTestId('portfolio-status-stopped').getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(r.getByTestId('portfolio-status-clear'))
    expect(r.getByTestId('portfolio-status-stopped').getAttribute('aria-pressed')).toBe('false')
  })
  it('Group and Sort are selects (the hint is in the option text), direction is a toggle, Density and Range are segments', async () => {
    const r = await setup()
    await openPanel(r)
    const sort = r.getByTestId('portfolio-view-sort-select')
    expect([...sort.options].map((o) => o.textContent)).toContain('Created (oldest first)')
    await fireEvent.update(r.getByTestId('portfolio-view-group-select'), 'status')
    expect(localStorage.getItem('webui-portfolio-group')).toBe('status')
    await fireEvent.update(sort, 'name')
    expect(localStorage.getItem('webui-portfolio-sort')).toBe('name')
    const dir = r.getByTestId('portfolio-sort-direction')
    expect(dir.getAttribute('aria-pressed')).toBe('false')
    await fireEvent.click(dir)
    expect(dir.getAttribute('aria-pressed')).toBe('true')
    expect([...sort.options].map((o) => o.textContent)).toContain('Name (Z to A)')
    await fireEvent.click(r.getByTestId('portfolio-view-density-compact'))
    expect(localStorage.getItem('webui-portfolio-density')).toBe('compact')
    await fireEvent.click(r.getByTestId('portfolio-range-1w'))
    expect(r.getByTestId('portfolio-range-key').textContent).toBe('1w')
    expect(r.getByTestId('portfolio-collapse-all')).toBeTruthy()
    expect(r.getByTestId('portfolio-expand-all')).toBeTruthy()
  })
  it('the Key is a collapsed disclosure and Actions stay', async () => {
    const r = await setup()
    await openPanel(r)
    const key = r.getByTestId('portfolio-options-key').querySelector('details')
    expect(key).toBeTruthy()
    expect(key.open).toBe(false)
  })
  it('desktop keeps radios and the All pill', async () => {
    const r = await setup({ width: 1024 })
    await openPanel(r)
    expect(r.getByTestId('portfolio-status-all')).toBeTruthy()
    expect(r.getByTestId('portfolio-view-group-status')).toBeTruthy()
    expect(r.queryByTestId('portfolio-view-sort-select')).toBeNull()
  })
})

describe('row menu rows (AC6)', () => {
  it('phones use 40 px items after the coarse 44 px rule; desktop spacing is untouched', () => {
    expect(menuSrc).toMatch(/@media \(pointer: coarse\) \{ \.pf-menu-item \{ min-height: 44px; \} \}\n[^\n]*\n@media \(max-width: 767\.98px\) \{ \.pf-menu-item \{[^}]*min-height: 40px/)
    expect(menuSrc).toMatch(/\.pf-menu-item \{\n  width: 100%;\n  min-height: 32px;/)
  })
})
