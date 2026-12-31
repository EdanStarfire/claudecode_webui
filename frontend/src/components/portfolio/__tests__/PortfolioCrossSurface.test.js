// Issue #2441 (P8): the Portfolio reads and writes ONE persisted fleet snapshot. A fake backend keeps it in
// memory behind the mocked api so a stop recorded elsewhere is a Resume in the Portfolio.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const IDS = ['a', 'b', 'c']
let backend
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  backend = { stopped: new Set(), processing: new Set() }
  api.get.mockImplementation(async (url) => {
    if (String(url).includes('/fleet-snapshot')) {
      return { stopped_session_ids: [...backend.stopped], processing_session_ids: [...backend.processing] }
    }
    return { id: 'root', name: 'User', children: [] }
  })
  api.post.mockImplementation(async (url, body) => {
    const u = String(url)
    if (u.endsWith('/halt-all')) {
      IDS.forEach((id) => backend.stopped.add(id))
      return { stopped_session_ids: IDS, failed_sessions: [], total_sessions: 3 }
    }
    if (u.endsWith('/fleet-snapshot/clear')) body.session_ids.forEach((id) => { backend.stopped.delete(id); backend.processing.delete(id) })
    if (u.endsWith('/fleet-snapshot/record')) body.session_ids.forEach((id) => backend.stopped.add(id))
    return {}
  })
})
afterEach(() => vi.restoreAllMocks())

const sessionsOf = (state) => IDS.map((id) => ({ session_id: id, name: id, project_id: 'p1', state, is_processing: false }))
async function mountPortfolio(state) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: IDS, order: 0 }]])
  useSessionStore(r.pinia).sessions = new Map(sessionsOf(state).map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}
const q = (sel) => document.querySelector(sel)

describe('the Portfolio shares the fleet snapshot', () => {
  it('a stop recorded elsewhere shows as Resume (N) in the Portfolio, and Portfolio Resume acts on it', async () => {
    backend.stopped = new Set(['a', 'b'])
    await mountPortfolio('terminated')
    await fireEvent.click(q('[data-testid="portfolio-group-row"][data-project-id="p1"] [data-testid="portfolio-menu-button"]'))
    expect(q('[data-testid="portfolio-menu-item-resume"]').textContent).toContain('Resume (2)')
    await fireEvent.click(q('[data-testid="portfolio-menu-item-resume"]'))
    await flushPromises()
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-delay"]'), '0')
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/a/start')
    expect(api.post).toHaveBeenCalledWith('/api/sessions/b/start')
    expect(backend.stopped.size).toBe(0)
  })
})
