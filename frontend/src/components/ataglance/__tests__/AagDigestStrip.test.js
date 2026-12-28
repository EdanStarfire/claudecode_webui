import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import AagDigestStrip from '../AagDigestStrip.vue'
import { REFRESH_MS } from '@/composables/useAagDigest'
import { api } from '@/utils/api'

vi.mock('@/utils/api', () => ({ api: { get: vi.fn() } }))

const digest = (over = {}) => ({
  schema_version: 1, turns_to_review: 14, turns_to_review_complete: true, sessions_waited: 3, errors: 1,
  followups_due: 2, new_asks: 1, spend: { usd: 12.4, turns: 20, turns_without_cost: 0 }, ...over,
})

function setHidden(hidden) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); setHidden(false) })
afterEach(() => { vi.useRealTimers() })

describe('AagDigestStrip', () => {
  it('shows the six numbers, each read with its label', async () => {
    api.get.mockResolvedValue(digest())
    render(AagDigestStrip)
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/digest')
    expect(screen.getByTestId('aag-digest-turns').textContent).toMatch(/14\s*turns to review/)
    expect(screen.getByTestId('aag-digest-waited').textContent).toMatch(/3\s*sessions waited on you/)
    expect(screen.getByTestId('aag-digest-errors').textContent).toMatch(/1\s*error$/)
    expect(screen.getByTestId('aag-digest-due').textContent).toMatch(/2\s*follow-ups came due/)
    expect(screen.getByTestId('aag-digest-asks').textContent).toMatch(/1\s*new ask from agents/)
    expect(screen.getByTestId('aag-digest-spend').textContent).toMatch(/\$12\.40\s*spend/)
    expect(screen.queryByTestId('aag-digest-incomplete')).toBeNull()
    expect(document.querySelector('[aria-live]')).toBeNull()
  })

  it('says the turns number is incomplete and never shows unknown spend as $0', async () => {
    api.get.mockResolvedValue(digest({
      turns_to_review_complete: false, spend: { usd: 3, turns: 5, turns_without_cost: 2 },
    }))
    render(AagDigestStrip)
    await flushPromises()
    expect(screen.getByTestId('aag-digest-incomplete')).toBeTruthy()
    expect(screen.getByTestId('aag-digest-spend').textContent).toMatch(/2 turns without a known cost/)

    api.get.mockResolvedValue(digest({ spend: { usd: null, turns: 5, turns_without_cost: 5 } }))
    vi.advanceTimersByTime(REFRESH_MS)
    await flushPromises()
    expect(screen.getByTestId('aag-digest-spend').textContent).toMatch(/not available/)
    expect(screen.getByTestId('aag-digest-spend').textContent).not.toMatch(/\$/)
  })

  it('shows zeros as zeros', async () => {
    api.get.mockResolvedValue(digest({
      turns_to_review: 0, sessions_waited: 0, errors: 0, followups_due: 0, new_asks: 0,
      spend: { usd: 0, turns: 0, turns_without_cost: 0 },
    }))
    render(AagDigestStrip)
    await flushPromises()
    expect(screen.getByTestId('aag-digest-turns').textContent).toMatch(/0\s*turns to review/)
    expect(screen.getByTestId('aag-digest-spend').textContent).toMatch(/\$0\.00/)
  })

  it('says the numbers are unavailable when the request fails, and recovers on the next refresh', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    api.get.mockRejectedValue(new Error('boom'))
    render(AagDigestStrip)
    await flushPromises()
    expect(screen.getByTestId('aag-digest-unavailable')).toBeTruthy()
    api.get.mockResolvedValue(digest())
    vi.advanceTimersByTime(REFRESH_MS)
    await flushPromises()
    expect(screen.queryByTestId('aag-digest-unavailable')).toBeNull()
    expect(screen.getByTestId('aag-digest-turns')).toBeTruthy()
    spy.mockRestore()
  })

  it('refreshes while visible, not while hidden, and at once when visible again', async () => {
    api.get.mockResolvedValue(digest())
    render(AagDigestStrip)
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(REFRESH_MS)
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(2)
    setHidden(true)
    vi.advanceTimersByTime(REFRESH_MS * 5)
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(2)
    setHidden(false)
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(REFRESH_MS)
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(4)
  })

  it('does not request while the page is hidden at mount', async () => {
    setHidden(true)
    api.get.mockResolvedValue(digest())
    render(AagDigestStrip)
    await flushPromises()
    expect(api.get).not.toHaveBeenCalled()
    setHidden(false)
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(1)
  })
})
