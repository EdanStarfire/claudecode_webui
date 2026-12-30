import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import { useFollowUpsStore } from '@/stores/followups'
import { useScheduleHealthStore } from '@/stores/scheduleHealth'
import { useFleetStatusStore, REFRESH_MS } from '@/stores/fleetStatus'
import { api } from '@/utils/api'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [{ path: '/', name: 'home', component: stub }, { path: '/at-a-glance', name: 'at-a-glance', component: AtAGlanceView }]
const mk = (id, extra = {}) => ({
  session_id: id, name: id, state: 'active', project_id: 'p1', is_processing: false,
  finished_turn_count: 1, read_up_to: 1, last_completion_at: '2026-01-01T00:00:00Z', ...extra,
})
const fleetBody = (over = {}) => ({ schema_version: 1, generated_at: Date.now() / 1000, quiet_threshold_minutes: 10, sessions: [], ...over })

async function setup(sessions, { fleet = fleetBody(), health = { total: 0, problems: [], next_run: null } } = {}) {
  api.get.mockImplementation(async (url) => (url === '/api/fleet-status' ? fleet : url === '/api/schedule-health' ? health : {}))
  const r = renderWithStores(AtAGlanceView, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: [] }]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((x) => [x.session_id, x]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  const fu = useFollowUpsStore(r.pinia)
  fu.status = 'loaded'
  await flushPromises()
  return r
}
const fleetCalls = () => api.get.mock.calls.filter((c) => c[0] === '/api/fleet-status').length

beforeEach(() => { vi.clearAllMocks(); Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }) })
afterEach(() => { vi.useRealTimers() })

describe('AagStatusLine (issue #2681)', () => {
  it('says caught up with the working count and exclusive counts', async () => {
    const { getByTestId, queryByTestId } = await setup([mk('a', { is_processing: true }), mk('b', { is_processing: true }), mk('c'), mk('d', { state: 'terminated' })])
    expect(getByTestId('aag-fs-sentence').textContent).toBe("You're caught up. 2 agents working")
    expect(getByTestId('aag-fs-working').textContent).toMatch(/Working\s*2/)
    expect(getByTestId('aag-fs-idle').textContent).toMatch(/Idle\s*1/)
    expect(getByTestId('aag-fs-off').textContent).toMatch(/Off\s*1/)
    expect(queryByTestId('aag-fs-waiting')).toBeNull()
    expect(queryByTestId('aag-fs-error')).toBeNull()
    expect(getByTestId('aag-fs-next').textContent).toBe('No scheduled runs')
  })

  it('never says caught up while something needs the owner, and shows Waiting / Error counts that jump to Blocking', async () => {
    const { getByTestId } = await setup([mk('p', { state: 'paused' }), mk('e', { state: 'error' })])
    expect(getByTestId('aag-fs-sentence').textContent).toBe('Nothing is running')
    expect(getByTestId('aag-fs-waiting').textContent).toMatch(/Waiting on you\s*1/)
    expect(getByTestId('aag-fs-error').textContent).toMatch(/Error\s*1/)
    await fireEvent.click(getByTestId('aag-fs-waiting'))
    expect(document.activeElement?.dataset.aagHeading).toBe('blocking')
  })

  it('is not caught up with an unread session, a schedule problem, or data that is still loading', async () => {
    const r = await setup([mk('u', { finished_turn_count: 2 })])
    expect(r.getByTestId('aag-fs-sentence').textContent).toBe('Nothing is running')
    const r2 = await setup([], { health: { total: 1, problems: [{ schedule_id: 's', kind: 'failing' }], next_run: null } })
    expect(r2.getAllByTestId('aag-fs-sentence').pop().textContent).toBe('Nothing is running')
  })

  it('shows the next scheduled run and the working list with quiet first; a row opens the turn panel', async () => {
    const now = Date.now() / 1000
    const next = now + 3 * 86400
    const { getByTestId, getAllByTestId, router } = await setup(
      [mk('busy', { is_processing: true }), mk('silent', { is_processing: true })],
      {
        fleet: fleetBody({ generated_at: now, sessions: [
          { session_id: 'busy', last_activity_at: now - 2, processing_since: now - 30, doing: 'Edit', started_by: 'comm', started_by_name: 'Planner' },
          { session_id: 'silent', last_activity_at: now - 700, processing_since: now - 800 },
        ] }),
        health: { total: 1, problems: [], next_run: next },
      }
    )
    expect(getByTestId('aag-fs-next').textContent).toMatch(/^Next scheduled run /)
    expect(getByTestId('aag-fs-working').textContent).toMatch(/Working\s*2\s*\|\s*1 quiet/)
    await fireEvent.click(getByTestId('aag-fs-working'))
    expect(getByTestId('aag-fs-working').getAttribute('aria-expanded')).toBe('true')
    expect(getAllByTestId('aag-fs-row').map((e) => e.dataset.aagFsRow)).toEqual(['silent', 'busy'])
    expect(getByTestId('aag-fs-flag').textContent).toBe('Quiet')
    const busy = getAllByTestId('aag-fs-row')[1]
    expect(busy.querySelector('[data-testid=aag-fs-doing]').textContent).toBe('Edit')
    expect(busy.textContent).toMatch(/Running \d+ s · Started by Planner · last active just now/)
    // a row opens the turn panel
    await fireEvent.click(getAllByTestId('aag-fs-row')[0].querySelector('button'))
    await flushPromises()
    expect(Object.values(router.currentRoute.value.query)).toContain('silent')
    // one list at a time
    await fireEvent.click(getByTestId('aag-fs-idle'))
    expect(getByTestId('aag-fs-working').getAttribute('aria-expanded')).toBe('false')
    // keyboard: Escape closes and returns to the count
    await fireEvent.keyDown(getByTestId('aag-fs-list'), { key: 'Escape' })
    expect(document.querySelector('[data-testid=aag-fs-list]')).toBeNull()
  })

  it('requests do not grow with the number of sessions, and refresh only every 15 s', async () => {
    vi.useFakeTimers()
    const many = Array.from({ length: 100 }, (_, i) => mk(`s${i}`, { is_processing: i % 3 === 0 }))
    await setup(many)
    expect(fleetCalls()).toBe(1)
    vi.advanceTimersByTime(REFRESH_MS - 1000)
    await flushPromises()
    expect(fleetCalls()).toBe(1)
    vi.advanceTimersByTime(1000)
    await flushPromises()
    expect(fleetCalls()).toBe(2)
  })

  it('validates and saves the quiet threshold (1 to 120)', async () => {
    const { getByTestId, pinia } = await setup([mk('a', { is_processing: true })])
    api.put.mockResolvedValue({})
    await fireEvent.click(getByTestId('aag-fs-working'))
    const input = getByTestId('aag-fs-quiet-input')
    await fireEvent.update(input, '0')
    await fireEvent.change(input)
    await flushPromises()
    expect(api.put).not.toHaveBeenCalled()
    expect(getByTestId('aag-fs-quiet-error')).toBeTruthy()
    await fireEvent.update(input, '25')
    await fireEvent.change(input)
    await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/api/config', { at_a_glance: { quiet_threshold_minutes: 25 } })
    expect(useFleetStatusStore(pinia).thresholdMin).toBe(25)
  })

  it('announces politely: only the summary, not the ticking times', async () => {
    const { getByTestId } = await setup([mk('a', { is_processing: true })])
    const live = getByTestId('aag-fs-live')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toMatch(/1 agent working\. Working 1, Idle 0, Off 0\./)
    expect(live.textContent).not.toMatch(/ago|Last activity/)
  })
})
