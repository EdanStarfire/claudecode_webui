import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { defineComponent, h, provide } from 'vue'
import { renderWithStores } from '@/test-utils/render'
import FhReport from '../FhReport.vue'
import FhAll from '../FhAll.vue'
import { apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({ apiGet: vi.fn(), api: { get: vi.fn() }, getAuthToken: vi.fn() }))

// Issue #2675: Report and All views of the Follow-ups page.
const totals = (o = {}) => ({ completed: { total: 1, by_owner: 1, by_agent: 0, by_system: 0 }, ignored: 0, new: 2, median_close_seconds: 3600, followup_responses: 3, prompts_answered: 1, turns_started: 4, agent_asked_first: 0.5, ...o })
const days = Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${24 + i}`, completed: 0, new: i === 6 ? 2 : 0, turn_started: i, followup_response: 1, prompt_answered: 0 }))
const item = (o) => ({ followup_id: 'f1', session_id: 's1', session_name: 'Alpha session', project_id: 'p1', project_name: 'Alpha', session_deleted: false, what: '<b>Ship</b> it', who: null, direction: 'you', status: 'done', source: 'agent', created_at: '2026-12-25T10:00:00+00:00', closed_at: '2026-12-28T10:00:00+00:00', closed_by: 'owner', close_reason: 'Verified', action_count: 2, last_action_at: '2026-12-28T10:00:00+00:00', ...o })
const REPORT = {
  days: 7, data_complete_from: 1798000000, period: { start: '2026-12-24', end: '2026-12-30', start_ts: 1798070400, end_ts: 1798675200, starts_before_data: false },
  previous_period: { available: true }, totals: totals(), previous_totals: totals({ new: 5 }), per_day: days,
  per_session: [{ session_id: 's1', session_name: 'Alpha session', project_name: 'Alpha', session_deleted: false, turn_started: 1, followup_response: 5, prompt_answered: 0 }, { session_id: 's2', session_name: 'Gone session', project_name: null, session_deleted: true, turn_started: 4, followup_response: 0, prompt_answered: 1 }],
  per_session_other: null,
  completed_with_actions: { total: 2, items: [item(), item({ followup_id: 'f2', session_id: 's2', session_name: 'Gone session', session_deleted: true, what: 'Old thing' })] },
  open_with_actions: { total: 1, items: [item({ followup_id: 'f3', status: 'open', direction: 'others', who: 'Maya', closed_at: null })] }, open_without_action: 3,
}
const open = { canOpen: (r) => !r.session_deleted, openFollowup: vi.fn(), openSession: vi.fn() }
const wrap = (comp, props) => defineComponent({ setup() { provide('fhActions', open); return () => h(comp, props) } })
const mountPage = (comp, props) => renderWithStores(wrap(comp, props), { routes: [{ path: '/', component: { template: '<div />' } }] })

beforeEach(() => { vi.clearAllMocks() })

describe('Report', () => {
  it('shows tiles, lists and the no-action line from one request', async () => {
    apiGet.mockResolvedValue(REPORT)
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet.mock.calls[0][0]).toBe('/api/followups/report')
    expect(document.querySelectorAll('[data-testid^="fh-tile-"]').length).toBe(6)
    expect(document.querySelector('[data-testid="fh-tile-new"]').textContent).toContain('down 3 from the previous 7 days')
    expect(document.querySelector('[data-testid="fh-no-action"]').textContent).toContain('3 open follow-ups had no action')
    expect(document.querySelector('[data-testid="fh-before-data"]')).toBeNull()
  })
  it('renders agent text as text, and gives an item of a deleted session no link', async () => {
    apiGet.mockResolvedValue(REPORT)
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    const first = document.querySelector('[data-testid="fh-completed-item"] [data-testid="fh-open"]')
    expect(first.textContent).toBe('<b>Ship</b> it')
    expect(first.querySelector('b')).toBeNull()
    const plain = document.querySelector('[data-testid="fh-title-plain"]')
    expect(plain.textContent).toBe('Old thing')
    expect(document.body.textContent).toContain('session deleted')
  })
  it('lists stepped-in sessions by turns started, with plain counts and the explanatory note and no score', async () => {
    apiGet.mockResolvedValue(REPORT)
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    const rows = [...document.querySelectorAll('[data-testid="fh-step-row"]')].map((r) => r.querySelector('th').textContent)
    expect(rows[0]).toContain('Gone session')
    expect(document.querySelector('[data-testid="fh-step-note"]').textContent).toMatch(/one-off session/)
    expect(document.querySelector('[data-testid="fh-step"]').textContent).not.toMatch(/score|threshold|flag/i)
  })
  it('says when the period starts before the recorded data and shows no comparison', async () => {
    apiGet.mockResolvedValue({ ...REPORT, period: { ...REPORT.period, starts_before_data: true }, previous_period: { available: false }, previous_totals: null })
    mountPage(FhReport, { days: 30 })
    await flushPromises()
    expect(document.querySelector('[data-testid="fh-before-data"]').textContent).toMatch(/recorded since/)
    expect(document.querySelector('[data-testid="fh-no-compare"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="fh-compare"]')).toBeNull()
  })
  it('Copy icon reads the complete lists and copies readable text', async () => {
    const write = vi.fn().mockResolvedValue()
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    apiGet.mockImplementation(async (url, { params } = {}) => {
      if (url.endsWith('/report')) return REPORT
      return params.status === 'done' ? { followups: [item()], total: 1 } : { followups: [item({ followup_id: 'f3', status: 'open', direction: 'others', who: 'Maya' })], total: 1 }
    })
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    await fireEvent.click(document.querySelector('[data-testid="fh-copy"]'))
    await flushPromises()
    const text = write.mock.calls[0][0]
    expect(text).toMatch(/^Follow-ups, Dec 24 – Dec 30, 2026/)
    expect(text).toContain('Waiting on others, moved in this period (1)')
    expect(document.querySelector('[data-testid="fh-copy-live"]').textContent).toBe('Copied the report as text.')
  })
  it('issue 2700: shows a check mark after copying, and a refused copy keeps the text open and clears the note', async () => {
    const write = vi.fn().mockResolvedValue()
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    const lists = async (url, { params } = {}) => (url.endsWith('/report') ? REPORT : { followups: [item()], total: 1, status: params.status })
    apiGet.mockImplementation(lists)
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    const btn = () => document.querySelector('[data-testid="fh-copy"]')
    expect(btn().textContent.trim()).toBe('')
    expect(btn().getAttribute('aria-label')).toBe('Copy report as text')
    await fireEvent.click(btn())
    await flushPromises()
    expect(btn().title).toBe('Copied!')
    write.mockRejectedValue(new Error('denied'))
    vi.useFakeTimers()
    await fireEvent.click(btn())
    await vi.advanceTimersByTimeAsync(0)
    expect(btn().title).toBe('Copy report as text')
    expect(document.querySelector('[data-testid="copy-icon-note"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="fh-copied"]').open).toBe(true)
    await vi.advanceTimersByTimeAsync(5100)
    expect(document.querySelector('[data-testid="copy-icon-note"]')).toBeNull()
    expect(document.querySelector('[data-testid="fh-copied"]').open).toBe(true)
    vi.useRealTimers()
  })
  it('issue 2700: lists that cannot be read give an error and no check mark', async () => {
    apiGet.mockImplementation(async (url) => { if (url.endsWith('/report')) return REPORT; throw new Error('x') })
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    await fireEvent.click(document.querySelector('[data-testid="fh-copy"]'))
    await flushPromises()
    expect(document.querySelector('[data-testid="fh-copy"]').title).toBe('Copy report as text')
    expect(document.querySelector('[data-testid="fh-copy-live"]').textContent).toBe('Could not read the lists to copy.')
    expect(document.querySelector('[data-testid="fh-copied"]')).toBeNull()
  })
  it('an unavailable analytics database says so', async () => {
    apiGet.mockRejectedValue(Object.assign(new Error('x'), { status: 503 }))
    mountPage(FhReport, { days: 7 })
    await flushPromises()
    expect(document.querySelector('[data-testid="fh-unavailable"]')).not.toBeNull()
  })
})

describe('All', () => {
  const LIST = { followups: [item({ followup_id: 'a', what: 'Older', last_action_at: '2026-12-26T10:00:00+00:00' }), item({ followup_id: 'b', what: 'Newer', last_action_at: '2026-12-29T10:00:00+00:00' })], total: 2, start_ts: 1798070400, end_ts: 1798675200, start: '2026-12-24', end: '2026-12-30' }
  it('lists the rows in server order and sends order=latest and the filters as parameters', async () => {
    apiGet.mockResolvedValue(LIST)
    mountPage(FhAll, { days: 14 })
    await flushPromises()
    expect([...document.querySelectorAll('[data-testid="fh-row"] [data-testid="fh-open"]')].map((e) => e.textContent)).toEqual(['Older', 'Newer'])
    expect(apiGet.mock.calls[0][1].params).toMatchObject({ days: 14, limit: 50, offset: 0, order: 'latest' })
    await fireEvent.click(document.querySelector('[data-testid="fh-direction-others"]'))
    await flushPromises()
    expect(apiGet.mock.calls.at(-1)[1].params).toMatchObject({ direction: 'others' })
    await fireEvent.click(document.querySelector('[data-testid="fh-status-ignored"]'))
    await flushPromises()
    expect(apiGet.mock.calls.at(-1)[1].params.status).toBe('open,snoozed,replied,done')
  })
  it('expands a row to the actions of the period with "Show N earlier"', async () => {
    apiGet.mockImplementation(async (url) => (url.endsWith('/history') ? { history: [
      { at: '2026-12-20T10:00:00+00:00', actor: 'agent', from: 'open', to: 'open', reason: 'old note', turn: 1, run: 1 },
      { at: '2026-12-28T10:00:00+00:00', actor: 'owner', from: 'open', to: 'done', reason: 'fine', turn: 2, run: 1 },
    ] } : { ...LIST, followups: [{ ...LIST.followups[0], created_at: '2026-12-01T10:00:00+00:00' }], total: 1 }))
    mountPage(FhAll, { days: 7 })
    await flushPromises()
    await fireEvent.click(document.querySelector('[data-testid="fh-toggle"]'))
    await flushPromises()
    expect([...document.querySelectorAll('[data-testid="fh-action"]')].map((e) => e.textContent)).toEqual([expect.stringContaining('Marked done')])
    const earlier = document.querySelector('[data-testid="fh-earlier"]')
    expect(earlier.textContent).toBe('Show 2 earlier')
    await fireEvent.click(earlier)
    expect(document.querySelectorAll('[data-testid="fh-action"]').length).toBe(3)
  })
})
