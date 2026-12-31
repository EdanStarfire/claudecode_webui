import { describe, it, expect } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import BreadcrumbNavHeader from '@/components/layout/BreadcrumbNavHeader.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/session/:sessionId', name: 'session', component: stub },
  { path: '/portfolio', name: 'portfolio', component: stub },
  { path: '/settings/schedules', name: 'settings', component: stub },
]

// Issue #2572: a project-scoped Portfolio makes its project the browsing project.
async function setup() {
  const r = renderWithStores(BreadcrumbNavHeader, { routes, initialRoute: '/session/b1' })
  const pStore = useProjectStore(r.pinia)
  const sStore = useSessionStore(r.pinia)
  const ui = useUIStore(r.pinia)
  pStore.projects = new Map([
    ['alpha', { project_id: 'alpha', name: 'Alpha Project', order: 0, session_ids: ['a1'] }],
    ['beta', { project_id: 'beta', name: 'Beta Project', order: 1, session_ids: ['b1'] }],
  ])
  sStore.sessions = new Map([
    ['a1', { session_id: 'a1', name: 'a1', project_id: 'alpha', state: 'active' }],
    ['b1', { session_id: 'b1', name: 'b1', project_id: 'beta', state: 'active' }],
  ])
  sStore.currentSessionId = 'b1'
  await r.router.isReady()
  await flushPromises()
  return { ...r, ui }
}
const crumb = () => document.querySelector('.project-crumb .crumb-text').textContent.trim()

describe('BreadcrumbNavHeader project crumb follows the route (#2572)', () => {
  it('browsing Beta, opening Alpha\'s Portfolio shows Alpha and survives an outside click', async () => {
    const r = await setup()
    expect(r.ui.browsingProjectId).toBe('beta')
    expect(crumb()).toBe('Beta Project')
    await r.router.push('/portfolio?project=alpha'); await flushPromises()
    expect(r.ui.browsingProjectId).toBe('alpha')
    expect(crumb()).toBe('Alpha Project')
    await fireEvent.click(document.body); await flushPromises()
    expect(crumb()).toBe('Alpha Project')
  })
  it('leaving the project scope for a session returns to the session project; settings routes leave the crumb alone', async () => {
    const r = await setup()
    await r.router.push('/portfolio?project=alpha'); await flushPromises()
    await r.router.push('/settings/schedules'); await flushPromises()
    expect(r.ui.browsingProjectId).toBe('beta') // session project (the scope is left)
    r.ui.setBrowsingProject('alpha')
    await r.router.push('/'); await flushPromises()
    expect(r.ui.browsingProjectId).toBe('alpha')
  })
  it('an unknown project scope names no project; the crumb link opens the project in the Portfolio', async () => {
    const r = await setup()
    await r.router.push('/portfolio?project=gone'); await flushPromises()
    expect(r.ui.browsingProjectId).toBe('beta')
    await fireEvent.click(document.querySelector('.project-crumb')); await flushPromises()
    expect(r.router.currentRoute.value.fullPath).toBe('/portfolio?project=beta')
  })
})
