import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioViewSwitch from '@/components/layout/PortfolioViewSwitch.vue'
import { useUIStore } from '@/stores/ui'
import { useProjectStore } from '@/stores/project'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'at-a-glance-root', component: stub },
  { path: '/overview', name: 'home', component: stub },
  { path: '/project/:projectId', name: 'project', component: stub },
  { path: '/portfolio', name: 'portfolio', component: stub },
  { path: '/at-a-glance', name: 'at-a-glance', component: stub },
]

beforeEach(() => localStorage.clear())

async function setup(lastViewRoutes) {
  const r = renderWithStores(PortfolioViewSwitch, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  await flushPromises()
  const ui = useUIStore(r.pinia)
  if (lastViewRoutes) ui.setLastViewRoutes(lastViewRoutes)
  return { ...r, ui }
}

describe('PortfolioViewSwitch on At a Glance (issue #2632)', () => {
  it('navigates for both sides, including the stored one, and keeps the stored choice', async () => {
    const { getByTestId, router, ui } = await setup({ portfolio: '/portfolio?project=p1' })
    ui.setViewMode('portfolio')
    await flushPromises()
    expect(getByTestId('view-switch-portfolio').className).toContain('stored')
    expect(getByTestId('view-switch-portfolio').className).not.toContain('active')
    await fireEvent.click(getByTestId('view-switch-portfolio'))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=p1')
    expect(ui.viewMode).toBe('portfolio')
  })

  it('Overview goes to the last project, or the Overview start page when that project is gone', async () => {
    const { getByTestId, router, ui, pinia } = await setup({ overview: '/project/gone' })
    useProjectStore(pinia).projects = new Map([['p1', { project_id: 'p1' }]])
    await fireEvent.click(getByTestId('view-switch-overview'))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/overview')
    expect(ui.viewMode).toBe('overview')
  })
})
