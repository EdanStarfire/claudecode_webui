import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioViewSwitch from '@/components/layout/PortfolioViewSwitch.vue'
import { useUIStore } from '@/stores/ui'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/overview', name: 'home', component: stub },
  { path: '/project/:projectId', name: 'project', component: stub },
  { path: '/portfolio', name: 'portfolio', component: stub },
  { path: '/session/:sessionId', name: 'session', component: stub },
  { path: '/settings/features', name: 'settings-features', component: stub },
]

beforeEach(() => localStorage.clear())

async function setup(initialRoute) {
  const r = renderWithStores(PortfolioViewSwitch, { routes, initialRoute })
  await r.router.isReady()
  await r.router.push(initialRoute) // install() starts its own initial navigation to '/'
  await flushPromises()
  return { ...r, ui: useUIStore(r.pinia) }
}

describe('PortfolioViewSwitch', () => {
  it('is a labelled radiogroup with two radios and a roving tabindex', async () => {
    const { getByRole, getAllByRole } = await setup('/overview')
    expect(getByRole('radiogroup', { name: 'View' })).toBeTruthy()
    const radios = getAllByRole('radio')
    expect(radios.map((r) => r.textContent)).toEqual(['Overview', 'Portfolio'])
    expect(radios[0].getAttribute('aria-checked')).toBe('true')
    expect(radios[0].tabIndex).toBe(0)
    expect(radios[1].tabIndex).toBe(-1)
  })

  it('arrow keys move and select; Home/End work; Space selects', async () => {
    const { getAllByRole, ui } = await setup('/session/s1')
    const [overview, portfolio] = getAllByRole('radio')
    await fireEvent.keyDown(overview, { key: 'ArrowRight' })
    expect(ui.viewMode).toBe('portfolio')
    await fireEvent.keyDown(portfolio, { key: 'Home' })
    expect(ui.viewMode).toBe('overview')
    await fireEvent.keyDown(overview, { key: 'End' })
    expect(ui.viewMode).toBe('portfolio')
    await fireEvent.keyDown(portfolio, { key: 'ArrowUp' })
    expect(ui.viewMode).toBe('overview')
    await fireEvent.keyDown(portfolio, { key: ' ' })
    expect(ui.viewMode).toBe('portfolio')
  })

  it('persists the choice', async () => {
    const { getByTestId } = await setup('/session/s1')
    await fireEvent.click(getByTestId('view-switch-portfolio'))
    expect(localStorage.getItem('webui-view-mode')).toBe('portfolio')
  })

  const matrix = [
    // [start route, choose, expected path+query]
    ['/project/p1', 'portfolio', '/portfolio?project=p1'],
    ['/overview', 'portfolio', '/portfolio'],
    ['/session/s1', 'portfolio', '/session/s1'],
    ['/settings/features', 'portfolio', '/settings/features'],
  ]
  it.each(matrix)('from %s choosing %s lands on %s', async (start, mode, expected) => {
    const { getByTestId, router } = await setup(start)
    await fireEvent.click(getByTestId(`view-switch-${mode}`))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe(expected)
  })

  it.each([
    ['/portfolio?project=p1', '/project/p1'],
    ['/portfolio', '/overview'],
  ])('from %s choosing overview lands on %s', async (start, expected) => {
    localStorage.setItem('webui-view-mode', 'portfolio')
    const { getByTestId, router } = await setup(start)
    await fireEvent.click(getByTestId('view-switch-overview'))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe(expected)
  })

  it('overview from an unknown project scope goes home, not to a deleted project', async () => {
    localStorage.setItem('webui-view-mode', 'portfolio')
    const { getByTestId, router, pinia } = await setup('/portfolio?project=ghost')
    const { useProjectStore } = await import('@/stores/project')
    useProjectStore(pinia).projects = new Map([['p1', { project_id: 'p1' }]])
    await fireEvent.click(getByTestId('view-switch-overview'))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/overview')
  })

  it('choosing overview on a non-Portfolio route changes the preference only', async () => {
    localStorage.setItem('webui-view-mode', 'portfolio')
    const { getByTestId, router, ui } = await setup('/session/s1')
    await fireEvent.click(getByTestId('view-switch-overview'))
    await flushPromises()
    expect(ui.viewMode).toBe('overview')
    expect(router.currentRoute.value.fullPath).toBe('/session/s1')
  })

  it('reverts the preference when the navigation is blocked', async () => {
    const { getByTestId, router, ui } = await setup('/project/p1')
    router.beforeEach((to) => (to.name === 'portfolio' ? false : true))
    await fireEvent.click(getByTestId('view-switch-portfolio'))
    await flushPromises()
    expect(ui.viewMode).toBe('overview')
  })
})
