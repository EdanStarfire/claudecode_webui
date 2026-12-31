import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import SummarizerComparison from '../SummarizerComparison.vue'

const apiGet = vi.hoisted(() => vi.fn())
const apiPut = vi.hoisted(() => vi.fn())
vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet, apiPost: vi.fn(), apiPut, getAuthToken: vi.fn(() => null),
}))

const DONE = {
  job_id: 'j1', session_id: 's1', session_name: 'Export work', result_id: 'r1', run: 1, turn: 3, ts: 1_800_000_000, status: 'done', reason: null,
  rule: 'sentence', rule_headline: 'I profiled the nightly export <b>today</b>.', headline: 'Index added in a scratch branch', outcome: 'needs_you',
  changed: ['orders index'], asks: [{ what: 'Merge now or check the replica?', quote: 'Do you want me to merge the index now?' }], dropped_asks: 1,
  duration_s: 2.4, cost_usd: 0.0021, mark: null, link: true, debug: true,
}
const FAILED = { ...DONE, job_id: 'j2', result_id: 'r2', turn: 2, ts: 1_799_999_000, status: 'failed', reason: 'timeout', headline: null, outcome: null, changed: null, asks: null, mark: null, link: false, debug: false, session_name: null }
const STATS = {
  days: 14, totals: { jobs: 2, done: 1, failed: 1, skipped: 0, cost_usd: 0.0021 }, by_reason: [{ status: 'failed', reason: 'timeout', count: 1 }],
  per_day: [{ day: '2026-12-30', jobs: 2, failed: 1, skipped: 0, cost_usd: 0.0021 }], median_duration_s: 2.4, marked: 2, good: 1, bad: 1, good_share: 0.5,
}

function route(url) {
  if (url.startsWith('/api/summarizer/jobs/')) return Promise.resolve({ job_id: 'j1', input: 'BEGIN UNTRUSTED n\nexact input', raw_output: '{"structured_output": {}}' })
  if (url.startsWith('/api/summarizer/jobs')) return Promise.resolve({ jobs: [DONE, FAILED] })
  if (url.startsWith('/api/summarizer/stats')) return Promise.resolve(STATS)
  if (url === '/api/summarizer') return Promise.resolve({ enabled: true, limit_reached: true, daily_limit: 500, jobs_today: 500 })
  return Promise.reject(new Error(`unexpected ${url}`))
}

function mount() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return render(SummarizerComparison, {
    global: { plugins: [pinia], stubs: { 'router-link': { props: ['to'], template: '<a data-testid="row-open-turn" :data-to="JSON.stringify(to)"><slot /></a>' } } },
  })
}

describe('SummarizerComparison (issue #2724)', () => {
  beforeEach(() => {
    apiGet.mockReset()
    apiPut.mockReset()
    apiGet.mockImplementation(route)
    apiPut.mockResolvedValue({ success: true })
  })

  it('lists rule headline, summary fields, status, duration, cost and a link to the turn, as plain text', async () => {
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    expect(rows).toHaveLength(2)
    const first = within(rows[0])
    expect(first.getByTestId('row-rule').textContent).toContain('I profiled the nightly export <b>today</b>.')
    expect(rows[0].querySelector('b')).toBeNull() // never markdown or HTML
    expect(first.getByTestId('row-summary').textContent).toContain('Index added in a scratch branch')
    expect(first.getByTestId('row-summary').textContent).toContain('Needs you')
    expect(first.getByTestId('row-summary').textContent).toContain('orders index')
    expect(first.getByTestId('row-summary').textContent).toContain('Do you want me to merge the index now?')
    expect(first.getByTestId('row-summary').textContent).toContain('Auto-generated')
    expect(first.getByTestId('row-status').textContent).toContain('Done')
    expect(rows[0].textContent).toContain('2.4 s')
    expect(rows[0].textContent).toContain('$0.0021')
    expect(JSON.parse(first.getByTestId('row-open-turn').dataset.to)).toEqual({ path: '/portfolio', query: { panel: 's1', turn: '3' } })
    const second = within(rows[1])
    expect(second.getByTestId('row-status').textContent).toContain('Timed out')
    expect(second.getByTestId('row-summary').textContent).toContain('No summary text is kept')
    expect(second.queryByTestId('row-open-turn')).toBeNull()
    expect(second.getByTestId('row-no-turn').textContent).toBe('Session deleted')
  })

  it('shows the totals: jobs, failures by reason, median time, cost per day, share marked Good', async () => {
    mount()
    await screen.findAllByTestId('summarizer-row')
    expect(screen.getByTestId('total-jobs').textContent).toContain('2')
    expect(screen.getByTestId('total-failed').textContent).toContain('1 × Timed out (120 s)')
    expect(screen.getByTestId('total-median').textContent).toContain('2.4 s')
    expect(screen.getByTestId('total-cost').textContent).toContain('$0.0021')
    expect(screen.getByTestId('total-good').textContent).toContain('50 %')
    expect(screen.getByTestId('per-day').textContent).toContain('2026-12-30')
  })

  it('shows the daily-limit notice', async () => {
    mount()
    expect((await screen.findByTestId('summarizer-limit-notice')).textContent).toContain('daily limit of 500')
  })

  it('stores a Good mark, clears it by pressing again, and reverts when saving fails', async () => {
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    const good = within(rows[0]).getByTestId('mark-good')
    await fireEvent.click(good)
    expect(apiPut).toHaveBeenCalledWith('/api/summarizer/jobs/j1/mark', { mark: 'good' })
    await waitFor(() => expect(good.getAttribute('aria-pressed')).toBe('true'))
    await fireEvent.click(good)
    expect(apiPut).toHaveBeenLastCalledWith('/api/summarizer/jobs/j1/mark', { mark: null })
    await waitFor(() => expect(good.getAttribute('aria-pressed')).toBe('false'))
    apiPut.mockRejectedValueOnce(new Error('nope'))
    await fireEvent.click(within(rows[0]).getByTestId('mark-bad'))
    await waitFor(() => expect(within(rows[0]).getByRole('alert').textContent).toContain('nope'))
    expect(within(rows[0]).getByTestId('mark-bad').getAttribute('aria-pressed')).toBe('false')
  })

  it('cannot mark a job that has no summary', async () => {
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    expect(within(rows[1]).getByTestId('mark-good').disabled).toBe(true)
  })

  it('opens the exact input and raw output of a kept job as plain text, only where kept', async () => {
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    expect(within(rows[1]).queryByTestId('row-debug')).toBeNull()
    await fireEvent.click(within(rows[0]).getByTestId('row-debug'))
    expect((await screen.findByTestId('debug-input')).textContent).toBe('BEGIN UNTRUSTED n\nexact input')
    expect(screen.getByTestId('debug-output').textContent).toContain('structured_output')
    expect(apiGet).toHaveBeenCalledWith('/api/summarizer/jobs/j1/debug')
  })

  it('says when a kept job is gone', async () => {
    apiGet.mockImplementation((url) => (url.endsWith('/debug') ? Promise.reject(Object.assign(new Error('x'), { status: 404 })) : route(url)))
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    await fireEvent.click(within(rows[0]).getByTestId('row-debug'))
    expect((await screen.findByTestId('row-debug-panel')).textContent).toContain('No longer kept')
  })

  it('asks for the next page with the time of the last row', async () => {
    const page = Array.from({ length: 25 }, (_, i) => ({ ...DONE, job_id: `p${i}`, ts: 1000 - i }))
    apiGet.mockImplementation((url) => (url.startsWith('/api/summarizer/jobs?') ? Promise.resolve({ jobs: page }) : route(url)))
    mount()
    await screen.findAllByTestId('summarizer-row')
    await fireEvent.click(screen.getByTestId('summarizer-more'))
    await waitFor(() => expect(apiGet.mock.calls.some(([u]) => u.includes('before=976'))).toBe(true))
  })
})
