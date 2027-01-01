import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import SummarizerJob from '../SummarizerJob.vue'
import { notify } from '@/composables/useNotifications'
import { useSessionStore } from '@/stores/session'

const apiGet = vi.hoisted(() => vi.fn())
vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet, apiPost: vi.fn(), apiPut: vi.fn(), getAuthToken: vi.fn(() => null),
}))

const view = (job) => ({ session_id: 's1', state: 'active', is_processing: false, job })
const JOB = {
  status: 'done', started_at: 100, ended_at: 102.5, duration_s: 2.5, duration_ms: 1800,
  message: { text: 'exact <b>message</b>', metadata: { source: { turn: 4 } } },
  structured_output: { headline: 'Merged', outcome: 'finished' }, structured_output_status: 'returned', errors: [],
  usage: { input_tokens: 1200, output_tokens: 90, cache_read_tokens: 300, cache_write_tokens: 50, total_tokens: 1640 }, cost_usd: 0.0021, model: 'claude-haiku-5-5',
}

function mount(extra = {}) {
  const pinia = createPinia()
  setActivePinia(pinia)
  return render(SummarizerJob, { props: { sessionId: 's1', ...extra }, global: { plugins: [pinia] } })
}

describe('SummarizerJob (issue #2723)', () => {
  beforeEach(() => apiGet.mockReset())

  it('shows tokens, cost, time and the result status, and neither the message nor the result (shown once by the turn)', async () => {
    apiGet.mockResolvedValue(view(JOB))
    mount()
    expect((await screen.findByTestId('sj-time')).textContent).toBe('2.5 s')
    expect(screen.queryByTestId('summarizer-job-message')).toBeNull()
    expect(screen.queryByTestId('summarizer-job-result')).toBeNull()
    expect(screen.getByTestId('summarizer-job-stats').textContent).toContain('returned')
    expect(screen.getByTestId('summarizer-job-meta').closest('details').open).toBe(false)
    expect(screen.getByTestId('sj-tokens').textContent).toContain('1.2K in')
    expect(screen.getByTestId('sj-tokens').textContent).toContain('90 out')
    expect(screen.getByTestId('sj-cost').textContent).toBe('$0.0021')
    expect(screen.getByTestId('summarizer-job-status').textContent).toBe('Done')
    expect(apiGet).toHaveBeenCalledWith('/api/summarizer/sessions/s1/job')
  })

  it('leaves the errors to Final message in the turn view, and never shows another job than the turn\'s', async () => {
    apiGet.mockResolvedValue(view({ ...JOB, status: 'error', errors: ['Not logged in'], message: { ...JOB.message, message_id: 'm2' } }))
    mount({ turnView: true, messageId: 'm2' })
    await screen.findByTestId('sj-time')
    expect(screen.queryByTestId('summarizer-job-errors')).toBeNull()
  })

  it('says the job is gone when the session holds a newer one', async () => {
    apiGet.mockResolvedValue(view({ ...JOB, message: { ...JOB.message, message_id: 'm3' } }))
    mount({ turnView: true, messageId: 'm2' })
    expect(await screen.findByTestId('summarizer-job-stale')).toBeTruthy()
    expect(screen.queryByTestId('sj-time')).toBeNull()
    expect(screen.queryByTestId('summarizer-job-status')).toBeNull()
  })

  it('shows errors of a failed job', async () => {
    apiGet.mockResolvedValue(view({ ...JOB, status: 'error', structured_output: null, errors: ['Output did not match the schema'] }))
    mount()
    expect((await screen.findByTestId('summarizer-job-errors')).textContent).toContain('Output did not match the schema')
    expect(screen.getByTestId('summarizer-job-status').textContent).toBe('Failed')
  })

  it('says so before the first job', async () => {
    apiGet.mockResolvedValue(view(null))
    mount()
    expect(await screen.findByTestId('summarizer-job-empty')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('summarizer-job-status').textContent).toBe('No job'))
  })
})

describe('notifications skip system sessions', () => {
  it('returns before any channel is consulted', () => {
    setActivePinia(createPinia())
    const store = useSessionStore()
    store.sessions = new Map([['sys', { session_id: 'sys', system_kind: 'summarizer' }]])
    const spy = vi.spyOn(Storage.prototype, 'getItem')
    notify('task_complete', { sessionId: 'sys', sessionName: 'Summarizer 1' })
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
