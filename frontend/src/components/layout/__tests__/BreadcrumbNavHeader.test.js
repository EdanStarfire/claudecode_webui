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

// Issue #2715: the bar exists only in the full session view; its browsing project follows the opened session
// (also when it mounts after the session is current).
async function setup(initialRoute = '/session/b1') {
  const r = renderWithStores(BreadcrumbNavHeader, { routes, initialRoute })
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
  return { ...r, ui, sStore }
}
const crumb = () => document.querySelector('.project-crumb .crumb-text').textContent.trim()

describe('BreadcrumbNavHeader follows the opened session (#2715)', () => {
  it('shows the project of the opened session and follows a session switch', async () => {
    const r = await setup()
    expect(r.ui.browsingProjectId).toBe('beta')
    expect(crumb()).toBe('Beta Project')
    r.sStore.currentSessionId = 'a1'; await flushPromises()
    expect(r.ui.browsingProjectId).toBe('alpha')
    expect(crumb()).toBe('Alpha Project')
  })
  it('an outside click returns to the session project', async () => {
    const r = await setup()
    r.ui.setBrowsingProject('alpha'); await flushPromises()
    await fireEvent.click(document.body); await flushPromises()
    expect(r.ui.browsingProjectId).toBe('beta')
  })
  it('the project crumb opens the project in the Portfolio', async () => {
    const r = await setup()
    await fireEvent.click(document.querySelector('.project-crumb')); await flushPromises()
    expect(r.router.currentRoute.value.fullPath).toBe('/portfolio?project=beta')
  })
})
