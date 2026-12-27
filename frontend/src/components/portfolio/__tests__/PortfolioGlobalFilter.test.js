import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2553 (G4): the Options "Global group" filter through the real page.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]
const H = 3600000
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - H).toISOString(), ...extra })
const P = (id, name, session_ids) => ({ project_id: id, name, session_ids, order: id === 'p1' ? 0 : 1 })
const GG = [{ group_id: 'g1', name: 'Billing' }, { group_id: 'g2', name: 'Onboarding' }, { group_id: 'g3', name: 'Research' }]

let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
})
afterEach(() => errorSpy.mockRestore())

const q = (sel, root = document) => root.querySelector(sel)
const tid = (id) => q(`[data-testid="${id}"]`)
const ids = () => [...document.querySelectorAll('[data-testid="portfolio-session-row"]')].map((r) => r.getAttribute('data-session-id'))
const click = async (el) => { await fireEvent.click(el); await flushPromises() }

async function setup({ path = '/portfolio', groups = GG } = {}) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: path })
  await r.router.isReady()
  await r.router.push(path)
  useProjectStore(r.pinia).projects = new Map([P('p1', 'Alpha', ['a', 'b', 'c']), P('p2', 'Beta', ['d', 'e'])].map((p) => [p.project_id, p]))
  const sStore = useSessionStore(r.pinia)
  sStore.sessions = new Map([
    sess('a', { global_group_id: 'g1' }), sess('b', { global_group_id: 'g2' }), sess('c'),
    sess('d', { project_id: 'p2', global_group_id: 'g1' }), sess('e', { project_id: 'p2', state: 'terminated', global_group_id: 'g2' }),
  ].map((s) => [s.session_id, s]))
  const gStore = useGlobalGroupsStore(r.pinia)
  gStore.setGroups(groups)
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, gStore, sStore }
}
const openPanel = () => click(tid('portfolio-options-button'))
const toggle = (key) => click(tid(`portfolio-global-filter-${key}`))

describe('Global group filter (#2553)', () => {
  it('is hidden while no global group exists', async () => {
    await setup({ groups: [] })
    await openPanel()
    expect(tid('portfolio-options-global-filter')).toBeNull()
  })

  it('offers every group + No global group under All; selecting filters (OR), flattens, shows the summary and the badge', async () => {
    await setup()
    await openPanel()
    expect([...document.querySelectorAll('[data-testid^="portfolio-global-filter-"]')].map((e) => e.getAttribute('data-testid').slice('portfolio-global-filter-'.length))).toEqual(['gg:g1', 'gg:g2', 'gg:g3', 'gg:none'])
    await toggle('gg:g1')
    expect(tid('portfolio-global-filter-gg:g1').getAttribute('aria-pressed')).toBe('true')
    expect(ids()).toEqual(['a', 'd'])
    expect(q('[data-testid="portfolio-group-row"]')).toBeTruthy()
    await toggle('gg:none')
    expect(ids().sort()).toEqual(['a', 'c', 'd'])
    expect(tid('portfolio-summary-global').textContent).toContain('Global: Billing, No global group')
    expect(tid('portfolio-options-badge').textContent).toBe('2')
    expect(tid('portfolio-options-button').getAttribute('aria-label')).toBe('Options, 2 groups selected')
    await toggle('gg:g2')
    expect(tid('portfolio-summary-global').textContent).toContain('3 global groups')
    await click(tid('portfolio-global-groups-clear'))
    expect(ids()).toHaveLength(5)
    expect(tid('portfolio-options-badge')).toBeNull()
  })

  it('ANDs with the status filter and Clear all / the summary Clear reset it', async () => {
    await setup()
    await openPanel()
    await toggle('gg:g2')
    expect(ids().sort()).toEqual(['b', 'e'])
    await click(tid('portfolio-status-stopped') || q('[data-testid^="portfolio-status-"][data-testid$="stopped"]'))
    expect(ids()).toEqual(['e'])
    await click(tid('portfolio-summary-clear'))
    expect(ids()).toHaveLength(5)
    expect(tid('portfolio-global-filter-gg:g2').getAttribute('aria-pressed')).toBe('false')
  })

  it('a deleted selected group is ignored, never zeroing the list; a single-project scope offers only populated groups', async () => {
    const r = await setup()
    await openPanel()
    await toggle('gg:g3')
    expect(ids()).toHaveLength(0)
    r.gStore.setGroups(GG.filter((g) => g.group_id !== 'g3'))
    await flushPromises()
    expect(ids()).toHaveLength(5)
    expect(tid('portfolio-options-badge')).toBeNull()
    await toggle('gg:g1')
    await r.router.push('/portfolio?project=p2'); await flushPromises()
    expect([...document.querySelectorAll('[data-testid^="portfolio-global-filter-"]')].map((e) => e.getAttribute('data-testid').slice('portfolio-global-filter-'.length))).toEqual(['gg:g1', 'gg:g2'])
    expect(ids()).toEqual(['d'])
  })
})
