import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioTurnTools from '../PortfolioTurnTools.vue'
import { usePortfolioToolCallsStore } from '@/stores/portfolioToolCalls'
import { buildAnsweredView } from '@/utils/portfolioAnswered'
import { apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({ api: {}, apiGet: vi.fn(), getAuthToken: vi.fn() }))

const BASE = '/api/sessions/s1/turns/3/tool-calls'
const call = (id, name, extra = {}) => ({ tool_use_id: id, name, summary: `${name} summary`, status: 'completed', completed_at: 5, is_error: false, ...extra })
const detail = (id, name, extra = {}) => ({ tool_use_id: id, name, status: 'completed', input: { command: `cmd-${id}` }, result: { blocks: [{ type: 'text', text: `out-${id}`, truncated: false, total_chars: 5 }], total_chars: 5, truncated: false }, ...extra })
const tid = (id, root = document) => root.querySelector(`[data-testid="${id}"]`)
const rows = () => [...document.querySelectorAll('[data-testid="turn-tool-toggle"]')]

async function mount(props) {
  const r = renderWithStores(PortfolioTurnTools, { props: { calls: [], detailBase: BASE, ...props } })
  await fireEvent.click(tid('turn-tools-toggle'))
  return r
}
beforeEach(() => { apiGet.mockReset(); apiGet.mockImplementation(async (url) => detail(decodeURIComponent(url.split('/').pop()), 'Bash')) })

describe('PortfolioTurnTools expandable rows', () => {
  it('each row is a button with aria-expanded / aria-controls; the first expand fetches the detail route', async () => {
    await mount({ calls: [call('a', 'Bash'), call('b', 'Read')] })
    const [a] = rows()
    expect(a.tagName).toBe('BUTTON')
    expect(a.getAttribute('aria-expanded')).toBe('false')
    expect(apiGet).not.toHaveBeenCalled()
    await fireEvent.click(a)
    await flushPromises()
    expect(a.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(a.getAttribute('aria-controls'))).not.toBe(null)
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet.mock.calls[0][0]).toBe(`${BASE}/a`)
    expect(document.body.textContent).toContain('out-a')
    expect(document.activeElement === a || document.activeElement === document.body).toBe(true)
  })
  it('several rows stay open; collapsing hides, re-expanding does not refetch', async () => {
    await mount({ calls: [call('a', 'Bash'), call('b', 'Bash')] })
    const [a, b] = rows()
    await fireEvent.click(a); await flushPromises()
    await fireEvent.click(b); await flushPromises()
    expect(document.querySelectorAll('[data-testid="tool-detail"]')).toHaveLength(2)
    await fireEvent.click(a)
    expect(document.querySelectorAll('[data-testid="tool-detail"]')).toHaveLength(1)
    await fireEvent.click(a); await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(2)
  })
  it('the list keeps data-no-step so arrow keys never step turns inside it', async () => {
    await mount({ calls: [call('a', 'Bash')] })
    expect(document.querySelector('#pf-toollist').hasAttribute('data-no-step')).toBe(true)
    expect(document.querySelector('[data-testid="turn-tool-toggle"]').closest('[data-no-step]')).not.toBe(null)
  })
  it('a call that finishes (revision change) refreshes its open detail without a click', async () => {
    const r = await mount({ calls: [call('a', 'Bash', { status: 'running', completed_at: null })] })
    await fireEvent.click(rows()[0]); await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(1)
    await r.wrapper.setProps({ calls: [call('a', 'Bash', { status: 'completed', completed_at: 9 })], detailBase: BASE })
    await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(2)
  })
  it('AskUserQuestion with an answered view opens it straight from the turn (no fetch) and keeps the chip', async () => {
    const view = buildAnsweredView({ questions: [{ question: 'Q?', options: [{ label: 'A' }] }], answers: { 'Q?': 'A' }, outcome: 'answered' })
    await mount({ calls: [call('q', 'AskUserQuestion')], answered: { q: view } })
    expect(tid('turn-tool-answered').textContent).toBe('answered')
    await fireEvent.click(rows()[0])
    expect(tid('turn-answered')).not.toBe(null)
    expect(apiGet).not.toHaveBeenCalled()
  })
  it('archived runs use the archive twin base', async () => {
    const base = '/api/projects/p1/archives/s1/a1/turns/2/tool-calls'
    await mount({ calls: [call('a', 'Bash')], detailBase: base })
    await fireEvent.click(rows()[0]); await flushPromises()
    expect(apiGet.mock.calls[0][0]).toBe(`${base}/a`)
  })
  it('rows without an id, or without any detail source, are not expandable; "more not shown" is plain', async () => {
    await mount({ calls: [call(null, 'Bash')], truncated: true, totalCount: 5 })
    expect(rows()).toHaveLength(0)
    expect(document.body.textContent).toContain('4 more not shown')
    document.body.innerHTML = ''
    await mount({ calls: [call('a', 'Bash')], detailBase: null })
    expect(rows()).toHaveLength(0)
  })
  it('a failed fetch shows an error with Retry; 404 reads not in this history', async () => {
    apiGet.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500, data: {} }))
    await mount({ calls: [call('a', 'Bash'), call('b', 'Bash')] })
    await fireEvent.click(rows()[0]); await flushPromises()
    expect(tid('tool-detail-error').textContent).toContain('boom')
    await fireEvent.click(tid('tool-detail-retry')); await flushPromises()
    expect(tid('tool-detail-error')).toBe(null)
    apiGet.mockRejectedValueOnce(Object.assign(new Error('nf'), { status: 404, data: { detail: { code: 'tool_call_not_found' } } }))
    await fireEvent.click(rows()[1]); await flushPromises()
    expect(tid('tool-detail-not-found')).not.toBe(null)
  })
  it('clearing the store (panel close / session switch) drops loaded details', async () => {
    await mount({ calls: [call('a', 'Bash')] })
    await fireEvent.click(rows()[0]); await flushPromises()
    const store = usePortfolioToolCallsStore()
    expect(store.entries.size).toBe(1)
    store.clear()
    expect(store.entries.size).toBe(0)
  })
})
