import { describe, it, expect } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { fireEvent, screen } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import PortfolioButton from '@/components/layout/PortfolioButton.vue'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'

// Issue #2702: the header Portfolio button replaces the Overview | Portfolio switch.
const stub = { template: '<div />' }
const routes = ['/', '/session/:id', '/portfolio', '/settings/features'].map((path) => ({ path, name: path, component: stub }))
routes.find((r) => r.path === '/portfolio').name = 'portfolio'

async function setup(initialRoute, { last = '/portfolio', projects = ['p1'] } = {}) {
  const r = renderWithStores(PortfolioButton, { routes, initialRoute })
  useProjectStore(r.pinia).projects = new Map(projects.map((id) => [id, { project_id: id, name: id, session_ids: [] }]))
  useUIStore(r.pinia).setLastPortfolioRoute(last)
  await r.router.push(initialRoute)
  await flushPromises()
  return r
}
const btn = () => screen.getByTestId('portfolio-button')

describe('PortfolioButton', () => {
  it('is a plain button named Portfolio, not current away from the Portfolio', async () => {
    await setup('/')
    expect(btn().tagName).toBe('BUTTON')
    expect(btn().getAttribute('aria-label')).toBe('Portfolio')
    expect(btn().getAttribute('aria-current')).toBeNull()
  })

  it.each(['/', '/session/s1', '/settings/features'])('opens the last Portfolio scope from %s', async (from) => {
    const r = await setup(from, { last: '/portfolio?project=p1' })
    await fireEvent.click(btn()); await flushPromises()
    expect(r.router.currentRoute.value.fullPath).toBe('/portfolio?project=p1')
  })

  it('falls back to All when the remembered project no longer exists', async () => {
    const r = await setup('/', { last: '/portfolio?project=gone' })
    await fireEvent.click(btn()); await flushPromises()
    expect(r.router.currentRoute.value.fullPath).toBe('/portfolio')
  })

  it('is current on the Portfolio and selecting it changes nothing', async () => {
    const r = await setup('/portfolio?project=p1&panel=s1', { last: '/portfolio?project=p2', projects: ['p1', 'p2'] })
    expect(btn().getAttribute('aria-current')).toBe('page')
    await fireEvent.click(btn()); await flushPromises()
    expect(r.router.currentRoute.value.fullPath).toBe('/portfolio?project=p1&panel=s1')
  })
})
