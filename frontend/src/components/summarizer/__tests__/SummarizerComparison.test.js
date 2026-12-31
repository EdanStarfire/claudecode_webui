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

const openPanel = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useTurnPanelHost', () => ({ provideTurnPanelHost: () => ({ hostRootAttrs: { 'data-turn-panel-host': '' }, openPanel }) }))

const DONE = {
  job_id: 'j1', session_id: 's1', session_name: 'Export work', result_id: 'r1', run: 1, turn: 3, ts: 1_800_000_000, status: 'done', reason: null,
  rule: 'sentence', rule_headline: 'I profiled the nightly export <b>today</b>.', headline: 'Index added in a scratch branch', outcome: 'needs_you',
  changed: ['orders index'], asks: [{ what: 'Merge now or check the replica?', quote: 'Do you want me to merge the index now?' }], dropped_asks: 1,
  duration_s: 2.4, cost_usd: 0.0021, mark: null, link: true, debug: true, ask_marks: [null], agent_followup: false,
}
const FAILED = { ...DONE, job_id: 'j2', result_id: 'r2', turn: 2, ts: 1_799_999_000, status: 'failed', reason: 'timeout', headline: null, outcome: null, changed: null, asks: null, mark: null, link: false, debug: false, session_name: null }
const STATS = {
  days: 14, totals: { jobs: 2, done: 1, failed: 1, skipped: 0, cost_usd: 0.0021 }, by_reason: [{ status: 'failed', reason: 'timeout', count: 1 }],
  per_day: [{ day: '2026-12-30', jobs: 2, failed: 1, skipped: 0, cost_usd: 0.0021 }], median_duration_s: 2.4, unmarked: 40, marked: 2, good: 1, bad: 1, good_share: 0.5,
  asks: { total: 5, marked: 4, right: 3, wrong: 1, right_share: 0.75, right_without_followup: 2 },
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
    global: { plugins: [pinia], stubs: { TurnPanelLayer: true } },
  })
}

describe('SummarizerComparison (issue #2724)', () => {
  beforeEach(() => {
    apiGet.mockReset()
    apiPut.mockReset()
    openPanel.mockReset()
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
    expect(first.getByTestId('row-open-turn').tagName).toBe('BUTTON')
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

  it('opens the turn panel over the page at the row\'s turn, with the button as the focus-return element', async () => {
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    const button = within(rows[0]).getByTestId('row-open-turn')
    await fireEvent.click(button)
    expect(openPanel).toHaveBeenCalledTimes(1)
    const [id, opts] = openPanel.mock.calls[0]
    expect(id).toBe('s1')
    expect(opts.turn).toBe(3)
    expect(opts.opener).toBe(button)
    expect(opts.fallback()).toBe(button) // after a re-render the row's button is found again
  })

  it('asks the backend for Unmarked rows, and shows the unmarked count', async () => {
    mount()
    await screen.findAllByTestId('summarizer-row')
    expect(screen.getByTestId('summarizer-unmarked-count').textContent).toContain('40 unmarked')
    await fireEvent.update(screen.getByTestId('summarizer-filter'), 'unmarked')
    await waitFor(() => expect(apiGet.mock.calls.some(([u]) => u.startsWith('/api/summarizer/jobs?') && u.includes('unmarked=true') && !u.includes('status='))).toBe(true))
  })

  it('keeps a row in place while Unmarked is active when it is marked Good and then Bad', async () => {
    mount()
    await screen.findAllByTestId('summarizer-row')
    await fireEvent.update(screen.getByTestId('summarizer-filter'), 'unmarked')
    await waitFor(() => expect(apiGet.mock.calls.some(([u]) => u.includes('unmarked=true'))).toBe(true))
    const rows = await screen.findAllByTestId('summarizer-row')
    await fireEvent.click(within(rows[0]).getByTestId('mark-good'))
    await waitFor(() => expect(within(rows[0]).getByTestId('mark-good').getAttribute('aria-pressed')).toBe('true'))
    await fireEvent.click(within(rows[0]).getByTestId('mark-bad'))
    await waitFor(() => expect(within(rows[0]).getByTestId('mark-bad').getAttribute('aria-pressed')).toBe('true'))
    expect(screen.getAllByTestId('summarizer-row')[0]).toBe(rows[0]) // same element, same position
    expect(within(rows[0]).getByTestId('mark-good').getAttribute('aria-pressed')).toBe('false')
  })

  it('marks each ask Right or Wrong without marking the row, and clears a mark by pressing again', async () => {
    mount()
    const rows = await screen.findAllByTestId('summarizer-row')
    const row = within(rows[0])
    expect(within(rows[1]).queryByTestId('ask-right')).toBeNull() // only rows that have asks
    await fireEvent.click(row.getByTestId('ask-right'))
    expect(apiPut).toHaveBeenCalledWith('/api/summarizer/jobs/j1/asks/0/mark', { mark: 'right' })
    await waitFor(() => expect(row.getByTestId('ask-right').getAttribute('aria-pressed')).toBe('true'))
    expect(row.getByTestId('mark-good').getAttribute('aria-pressed')).toBe('false')
    expect(row.getByTestId('mark-bad').getAttribute('aria-pressed')).toBe('false')
    await fireEvent.click(row.getByTestId('ask-wrong'))
    expect(apiPut).toHaveBeenLastCalledWith('/api/summarizer/jobs/j1/asks/0/mark', { mark: 'wrong' })
    await fireEvent.click(row.getByTestId('ask-wrong'))
    expect(apiPut).toHaveBeenLastCalledWith('/api/summarizer/jobs/j1/asks/0/mark', { mark: null })
    apiPut.mockRejectedValueOnce(new Error('nope'))
    await fireEvent.click(row.getByTestId('ask-right'))
    await waitFor(() => expect(row.getByRole('alert').textContent).toContain('nope'))
    expect(row.getByTestId('ask-right').getAttribute('aria-pressed')).toBe('false')
  })

  it('says which asks the agent already followed up on and shows the ask totals', async () => {
    apiGet.mockImplementation((url) => (url.startsWith('/api/summarizer/jobs?') ? Promise.resolve({ jobs: [{ ...DONE, agent_followup: true }] }) : route(url)))
    mount()
    expect((await screen.findByTestId('ask-followup')).textContent).toContain('Agent recorded a follow-up')
    const tile = screen.getByTestId('total-asks').textContent
    expect(tile).toContain('75 %')
    expect(tile).toContain('5 asks')
    expect(screen.getByTestId('total-asks-nofollowup').textContent).toContain('2 Right without a follow-up')
  })
})
