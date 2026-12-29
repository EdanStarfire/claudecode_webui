import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { usePollingStore } from '@/stores/polling'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/at-a-glance', name: 'at-a-glance', component: AtAGlanceView },
]
const FLEET = ['/api/sessions', '/api/projects', '/api/followups', '/api/attention', '/api/global-groups', '/api/schedule-health']

const bodies = {
  '/api/sessions': { sessions: [] }, '/api/projects': { projects: [] }, '/api/followups': { followups: [] },
  '/api/attention': { sessions: [] }, '/api/global-groups': { groups: [] }, '/api/schedule-health': { total: 0, problems: [] },
}
const calls = () => [...api.get.mock.calls, ...apiGet.mock.calls].map((c) => c[0])
const count = (url) => calls().filter((u) => u === url).length

async function mountPage(start = 'loading') {
  const answer = async (url) => bodies[url] ?? {}
  api.get.mockImplementation(answer)
  apiGet.mockImplementation(answer)
  const r = renderWithStores({ template: '<AtAGlanceView />', components: { AtAGlanceView } }, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  useUIStore(r.pinia).setAppDataStatus(start)
  return r
}

beforeEach(() => { vi.clearAllMocks() })

describe('At a Glance cold load request counts (issue #2655)', () => {
  it('requests every fleet endpoint once while the app data loads under the open page', async () => {
    const r = await mountPage('loading')
    await usePollingStore(r.pinia).loadAppData()
    await flushPromises()
    for (const url of FLEET) expect(count(url), url).toBe(1)
  })

  it('still reloads the schedule list and attention when the app data is resynced later', async () => {
    const r = await mountPage('loading')
    await usePollingStore(r.pinia).loadAppData()
    await flushPromises()
    await usePollingStore(r.pinia).loadAppData()
    await flushPromises()
    expect(count('/api/schedule-health')).toBe(2)
    expect(count('/api/attention')).toBe(2)
    expect(count('/api/sessions')).toBe(2)
  })

  it('requests the schedule list once when the page opens after the app data loaded', async () => {
    const r = await mountPage('loaded')
    await flushPromises()
    expect(count('/api/schedule-health')).toBe(1)
    expect(count('/api/followups')).toBe(1)
    expect(count('/api/attention')).toBe(1)
    expect(r).toBeTruthy()
  })

  it('does not wait for a failed app data load to show the schedule list', async () => {
    const r = await mountPage('loading')
    useUIStore(r.pinia).setAppDataStatus('failed')
    await flushPromises()
    expect(count('/api/schedule-health')).toBe(1)
  })
})
