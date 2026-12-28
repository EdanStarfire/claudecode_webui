import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import AtAGlanceButton from '@/components/layout/AtAGlanceButton.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import { api } from '@/utils/api'
import { usePollingStore } from '@/stores/polling'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/at-a-glance', name: 'at-a-glance', component: AtAGlanceView },
]
const mk = (id, extra = {}) => ({
  session_id: id, name: id, state: 'active', project_id: 'p1', is_processing: false,
  finished_turn_count: 1, read_up_to: 1, last_completion_at: '2026-01-01T00:00:00Z', ...extra,
})

async function setup(sessions) {
  const r = renderWithStores({ template: '<AtAGlanceButton /><AtAGlanceView />', components: { AtAGlanceView, AtAGlanceButton } }, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  const ss = useSessionStore(r.pinia)
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: [] }]])
  ss.sessions = new Map(sessions.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, ss }
}

beforeEach(() => { vi.clearAllMocks(); api.post.mockResolvedValue({ success: true }) })

describe('At a Glance page (issue #2632)', () => {
  it('lists Blocking and Unread once each, and the badge equals their sum with the count in its name', async () => {
    const { getAllByTestId, getByTestId, getByRole } = await setup([
      mk('u1', { finished_turn_count: 2 }),
      mk('p1x', { state: 'paused', finished_turn_count: 2 }),
      mk('e1', { state: 'error', error_message: '<i>boom</i>' }),
      mk('read'),
    ])
    expect(getAllByTestId('aag-row').map((r) => r.dataset.aagRow)).toEqual(['p1x', 'e1', 'u1'])
    expect(getByTestId('at-a-glance-badge').textContent.trim()).toBe('3')
    expect(getByRole('button', { name: /At a Glance, 3 need you: 2 blocked, 1 unread/ })).toBeTruthy()
    expect(getByTestId('aag-error-text').textContent).toBe('<i>boom</i>')
    expect(getByTestId('aag-error-text').querySelector('i')).toBeNull()
  })

  it('hides sections that are not built yet', async () => {
    const { container, getByTestId } = await setup([])
    // Blocking, Unread and the two follow-up sections (AG8); Schedule health and the digest (AG10 / AG11) are still hidden.
    expect(container.querySelectorAll('section').length).toBe(4)
    expect(getByTestId('aag-section-next-actions')).toBeTruthy()
    expect(getByTestId('aag-section-waiting')).toBeTruthy()
  })

  it('shows loading / failed instead of an empty message while the data is not loaded', async () => {
    const { getByTestId, queryByTestId, pinia } = await setup([])
    useUIStore(pinia).setAppDataStatus('failed')
    await flushPromises()
    expect(getByTestId('aag-section-unread').textContent).toContain('could not be loaded')
    expect(queryByTestId('aag-empty')).toBeNull()
    const load = vi.spyOn(usePollingStore(pinia), 'loadAppData').mockResolvedValue()
    await fireEvent.click(getByTestId('aag-section-blocking').querySelector('button'))
    expect(load).toHaveBeenCalled()
  })

  it('Mark all read marks exactly the listed unread sessions and Undo restores unread', async () => {
    const { getByTestId, getAllByTestId, ss } = await setup([mk('a', { finished_turn_count: 2 }), mk('b', { finished_turn_count: 3 }), mk('e', { state: 'error', finished_turn_count: 2 })])
    await fireEvent.click(getByTestId('aag-mark-all-read'))
    await flushPromises()
    const posted = api.post.mock.calls.map((c) => c[0]).sort()
    expect(posted).toEqual(['/api/sessions/a/mark-read', '/api/sessions/b/mark-read'])
    expect(getAllByTestId('aag-row').map((r) => r.dataset.aagRow)).toEqual(['e'])
    await fireEvent.click(getByTestId('aag-undo'))
    await flushPromises()
    expect(api.post.mock.calls.map((c) => c[0]).filter((u) => u.endsWith('mark-unread')).sort()).toEqual(['/api/sessions/a/mark-unread', '/api/sessions/b/mark-unread'])
    expect(ss.isUnreviewed('a')).toBe(true)
  })

  it('reports a partial failure and keeps the failed session listed', async () => {
    api.post.mockImplementation(async (url) => { if (url.includes('/b/')) throw new Error('nope'); return { success: true } })
    const { getByTestId, getAllByTestId, getByText } = await setup([mk('a', { finished_turn_count: 2 }), mk('b', { finished_turn_count: 2 })])
    await fireEvent.click(getByTestId('aag-mark-all-read'))
    await flushPromises()
    expect(getAllByTestId('aag-row').map((r) => r.dataset.aagRow)).toEqual(['b'])
    expect(getByText(/Marked 1 read; 1 session could not be marked/)).toBeTruthy()
  })

  it('a failed Restart is reported and the row stays', async () => {
    api.post.mockRejectedValue(new Error('cannot'))
    const { getByTestId, getAllByTestId } = await setup([mk('e', { state: 'error' })])
    await fireEvent.click(getByTestId('aag-restart'))
    await flushPromises()
    expect(getAllByTestId('aag-row').length).toBe(1)
    expect(getByTestId('aag-restart-error').textContent).toContain('cannot')
  })
})
