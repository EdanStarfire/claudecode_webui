import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { useScheduleHealthStore } from '@/stores/scheduleHealth'
import { useUIStore } from '@/stores/ui'
import { api } from '@/utils/api'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/at-a-glance', name: 'at-a-glance', component: AtAGlanceView },
]
const NOW = Date.now() / 1000
const prob = (kind, extra = {}) => ({
  schedule_id: `s-${kind}`, project_id: 'p1', project_name: 'Alpha', name: `Sched ${kind}`, schedule_type: 'prompt',
  kind, at: NOW - 120, last_error: null, last_error_at: null, retries_used: 0, retries_left: 3, next_run: NOW + 60,
  missed_count: 0, missed_cause: null, session_id: 'sess-1', session_name: 'Runner', can_open: true, ...extra,
})

async function setup(health) {
  api.get.mockImplementation(async (url) => {
    if (url === '/api/schedule-health') return health
    return { executions: [{ execution_id: 'e1', actual_time: NOW - 60, status: 'error', error_message: '<b>boom</b>' }] }
  })
  const r = renderWithStores({ template: '<AtAGlanceView />', components: { AtAGlanceView } }, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}

beforeEach(() => { vi.clearAllMocks(); api.post.mockResolvedValue({}) })

describe('Schedule health section (issue #2638)', () => {
  it('says all schedules are healthy when nothing is wrong', async () => {
    const { getByTestId } = await setup({ total: 4, problems: [] })
    const section = getByTestId('aag-section-schedule-health')
    expect(section.textContent).toContain('All 4 schedules healthy.')
    expect(section.textContent).toContain('4 of 4 schedules healthy')
  })

  it('lists the kinds with their details; error text stays plain; ephemeral rows offer History instead of Open', async () => {
    const { getAllByTestId, getByTestId, queryAllByTestId } = await setup({
      total: 5,
      problems: [
        prob('auto_paused', { last_error: '<i>Queue full</i>', last_error_at: NOW - 30, retries_used: 3, retries_left: 0 }),
        prob('failing', { retries_used: 1, retries_left: 2, last_error: 'exit 1', last_error_at: NOW - 30 }),
        prob('missed', { missed_count: 3, missed_cause: 'downtime' }),
        prob('missed', { schedule_id: 'eph', name: 'Ephemeral', can_open: false, missed_cause: 'session_busy', missed_count: 1 }),
      ],
    })
    expect(getAllByTestId('aag-sh-chip').map((c) => c.textContent)).toEqual(['Auto-paused', 'Failing', 'Missed', 'Missed'])
    expect(getByTestId('aag-section-schedule-health').textContent).toContain('1 of 5 schedules healthy')
    const rows = getAllByTestId('aag-sh-row')
    expect(rows[0].querySelector('[data-testid=aag-sh-error]').textContent).toBe('<i>Queue full</i>')
    expect(rows[0].querySelector('[data-testid=aag-sh-error] i')).toBeNull()
    expect(rows[1].textContent).toContain('1 retry used, 2 left')
    expect(rows[2].textContent).toContain('3 runs missed')
    expect(rows[2].textContent).toContain('came due while the server was down')
    expect(queryAllByTestId('aag-sh-resume').length).toBe(1)
    expect(queryAllByTestId('aag-sh-open').length).toBe(3)
    expect(rows[3].querySelector('[data-testid=aag-sh-open]')).toBeNull()
    expect(rows[3].querySelector('[data-testid=aag-sh-history-btn]')).not.toBeNull()
  })

  it('Resume posts to the schedule and reports success; failure says why', async () => {
    const { getByTestId, findByText } = await setup({ total: 1, problems: [prob('auto_paused')] })
    await fireEvent.click(getByTestId('aag-sh-resume'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/legions/p1/schedules/s-auto_paused/resume')
    expect(await findByText('Resumed Sched auto_paused.')).toBeTruthy()
    api.post.mockRejectedValue(new Error('not paused'))
    await fireEvent.click(getByTestId('aag-sh-resume'))
    expect(await findByText(/Could not resume Sched auto_paused: not paused/)).toBeTruthy()
  })

  it('History loads the latest runs as plain text', async () => {
    const { getByTestId } = await setup({ total: 1, problems: [prob('failing')] })
    await fireEvent.click(getByTestId('aag-sh-history-btn'))
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/legions/p1/schedules/s-failing/history?limit=10')
    const h = getByTestId('aag-sh-history')
    expect(h.textContent).toContain('<b>boom</b>')
    expect(h.querySelector('b')).toBeNull()
  })

  it('refetches after a schedule event and shows a failed load instead of "healthy"', async () => {
    vi.useFakeTimers()
    try {
      const { getByTestId, pinia } = await setup({ total: 1, problems: [] })
      const calls = () => api.get.mock.calls.filter((c) => c[0] === '/api/schedule-health').length
      const before = calls()
      useScheduleHealthStore(pinia).onScheduleChanged()
      useScheduleHealthStore(pinia).onScheduleChanged()
      await vi.advanceTimersByTimeAsync(1000)
      expect(calls()).toBe(before + 1)
      api.get.mockRejectedValue(new Error('down'))
      useScheduleHealthStore(pinia).onScheduleChanged()
      await vi.advanceTimersByTimeAsync(1000)
      expect(getByTestId('aag-section-schedule-health').textContent).toContain('could not be loaded')
    } finally {
      vi.useRealTimers()
    }
  })
})
