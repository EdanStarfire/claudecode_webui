import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioProjectSelect from '@/components/portfolio/PortfolioProjectSelect.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', component: stub },
  { path: '/portfolio', name: 'portfolio', component: stub },
]

async function setup(scope = 'all', projectCount = 3) {
  const r = renderWithStores(PortfolioProjectSelect, { props: { scope }, routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  const projects = []
  const sessions = []
  for (let i = 0; i < projectCount; i++) {
    const ids = [`s${i}a`, `s${i}b`].slice(0, i % 3)
    ids.forEach((id) => sessions.push([id, { session_id: id, state: 'active' }]))
    projects.push([`p${i}`, { project_id: `p${i}`, name: i === 0 ? 'Alpha' : `Project ${i}`, session_ids: ids, order: i }])
  }
  useProjectStore(r.pinia).projects = new Map(projects)
  useSessionStore(r.pinia).sessions = new Map(sessions)
  await flushPromises()
  return r
}

beforeEach(() => localStorage.clear())

describe('PortfolioProjectSelect', () => {
  it('trigger has listbox semantics and an accessible name with the scope', async () => {
    const { getByTestId } = await setup('p0')
    const t = getByTestId('portfolio-project-select')
    expect(t.getAttribute('aria-haspopup')).toBe('listbox')
    expect(t.getAttribute('aria-expanded')).toBe('false')
    expect(t.getAttribute('aria-label')).toBe('Project filter: Alpha')
  })

  it('opens a listbox of options with counts; selected one is aria-selected', async () => {
    const { getByTestId, getAllByRole, getByRole } = await setup('p1')
    await fireEvent.click(getByTestId('portfolio-project-select'))
    expect(getByRole('listbox')).toBeTruthy()
    expect(getByTestId('portfolio-project-select').getAttribute('aria-expanded')).toBe('true')
    const opts = getAllByRole('option')
    expect(opts.map((o) => o.textContent.replace(/\s+/g, ' ').trim()))
      .toEqual(['All projects 3', 'Alpha 0', 'Project 1 1', 'Project 2 2'])
    expect(opts.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true', 'false'])
  })

  it('keyboard: arrows, Home/End, Enter selects and updates the route query', async () => {
    const { getByTestId, getByRole, router } = await setup()
    await fireEvent.click(getByTestId('portfolio-project-select'))
    const list = getByRole('listbox')
    await fireEvent.keyDown(list, { key: 'ArrowDown' })
    await fireEvent.keyDown(list, { key: 'ArrowDown' })
    await fireEvent.keyDown(list, { key: 'Enter' })
    await flushPromises()
    expect(router.currentRoute.value.query.project).toBe('p1')
  })

  it('choosing All projects clears the query', async () => {
    const { getByTestId, getByRole, router } = await setup('p1')
    await router.push({ path: '/portfolio', query: { project: 'p1' } })
    await fireEvent.click(getByTestId('portfolio-project-select'))
    await fireEvent.keyDown(getByRole('listbox'), { key: 'Home' })
    await fireEvent.keyDown(getByRole('listbox'), { key: ' ' })
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/portfolio')
  })

  it('type-ahead jumps to a matching option', async () => {
    const { getByTestId, getByRole, router } = await setup()
    await fireEvent.click(getByTestId('portfolio-project-select'))
    const list = getByRole('listbox')
    await fireEvent.keyDown(list, { key: 'a' })
    await fireEvent.keyDown(list, { key: 'Enter' })
    await flushPromises()
    // "a" matches "All projects" first (already selected): no navigation
    expect(router.currentRoute.value.query.project).toBeUndefined()
    await fireEvent.click(getByTestId('portfolio-project-select'))
    await fireEvent.keyDown(getByRole('listbox'), { key: 'p' })
    await fireEvent.keyDown(getByRole('listbox'), { key: 'r' })
    await fireEvent.keyDown(getByRole('listbox'), { key: 'o' })
    await fireEvent.keyDown(getByRole('listbox'), { key: 'j' })
    await fireEvent.keyDown(getByRole('listbox'), { key: 'e' })
    await fireEvent.keyDown(getByRole('listbox'), { key: 'Enter' })
    await flushPromises()
    expect(router.currentRoute.value.query.project).toBe('p1')
  })

  it('Escape closes and returns focus to the trigger', async () => {
    const { getByTestId, queryByRole, getByRole } = await setup()
    const t = getByTestId('portfolio-project-select')
    await fireEvent.click(t)
    await fireEvent.keyDown(getByRole('listbox'), { key: 'Escape' })
    await flushPromises()
    expect(queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(t)
  })

  it('a project removed while the list is open keeps the highlight valid (no throw on Enter)', async () => {
    const { getByTestId, getByRole, pinia } = await setup('all', 3)
    await fireEvent.click(getByTestId('portfolio-project-select'))
    await fireEvent.keyDown(getByRole('listbox'), { key: 'End' })
    useProjectStore(pinia).projects = new Map([['p0', { project_id: 'p0', name: 'Alpha', session_ids: [], order: 0 }]])
    await flushPromises()
    await fireEvent.keyDown(getByRole('listbox'), { key: 'Enter' })
    await flushPromises()
  })

  it('outside click closes', async () => {
    const { getByTestId, queryByRole } = await setup()
    await fireEvent.click(getByTestId('portfolio-project-select'))
    await fireEvent.mouseDown(document.body)
    await flushPromises()
    expect(queryByRole('listbox')).toBeNull()
  })

  it('many projects: all options render inside the scrollable popup', async () => {
    const { getByTestId, getAllByRole } = await setup('all', 60)
    await fireEvent.click(getByTestId('portfolio-project-select'))
    expect(getAllByRole('option')).toHaveLength(61)
  })
})
