import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { apiGet } from '@/utils/api'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2438 (Portfolio P5): control bar, time navigation and the keyboard rule through the real page.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]
const sess = (id, extra = {}) => ({ session_id: id, state: 'active', is_processing: false, ...extra })
const P = (id, name, session_ids = []) => ({ project_id: id, name, session_ids, order: 0 })

let errorSpy
beforeEach(() => {
  localStorage.clear()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
})
afterEach(() => {
  expect(errorSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore()
})

async function setup() {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha', ['a', 'b'])], ['p2', P('p2', 'Beta', ['c'])]])
  useSessionStore(r.pinia).sessions = new Map([['a', sess('a')], ['b', sess('b')], ['c', sess('c')]])
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}
const region = (r) => r.getByTestId('portfolio-axis')
const key = async (el, k, extra = {}) => { await fireEvent.keyDown(el, { key: k, ...extra }); await flushPromises() }
const pressed = (r) => ['1d', '1w', '2w', '6w', 'all'].filter((k) => r.getByTestId(`portfolio-range-${k}`).getAttribute('aria-pressed') === 'true')

describe('control bar', () => {
  it('holds the left cluster (#2439) then the time controls, with the default range pressed and no Now button', async () => {
    const r = await setup()
    const bar = r.getByTestId('portfolio-control-bar')
    const time = r.getByTestId('portfolio-time-controls')
    expect(time.querySelectorAll('button')).toHaveLength(5 + 2)
    // tab order: the left cluster (options, counts, summary) first, the time controls last (#2439)
    expect([...bar.children].map((c) => c.className.includes('pf-bar-left') ? 'left' : c.getAttribute('data-testid'))).toEqual(['left', 'portfolio-time-controls'])
    expect(pressed(r)).toEqual(['2w'])
    expect(r.queryByTestId('portfolio-now-button')).toBeNull()
    expect(r.getByTestId('portfolio-range-all').getAttribute('aria-label')).toBe('All (90 days)')
    expect(r.getByTestId('portfolio-zoom-in').getAttribute('aria-label')).toBe('Zoom in')
    expect(r.getByTestId('portfolio-range-text').textContent).toMatch(/– now$/)
  })

  it('is not rendered while the page shows a placeholder', async () => {
    const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
    await r.router.isReady()
    await flushPromises()
    expect(r.queryByTestId('portfolio-control-bar')).toBeNull()
  })

  it('a range button presses itself; zoom clears the pressed range; limits disable zoom (clicks ignored)', async () => {
    const r = await setup()
    await fireEvent.click(r.getByTestId('portfolio-range-1w'))
    expect(pressed(r)).toEqual(['1w'])
    await fireEvent.click(r.getByTestId('portfolio-zoom-in'))
    expect(pressed(r)).toEqual([])
    for (let i = 0; i < 12; i++) await fireEvent.click(r.getByTestId('portfolio-zoom-in'))
    expect(r.getByTestId('portfolio-zoom-in').getAttribute('aria-disabled')).toBe('true')
    const text = r.getByTestId('portfolio-range-text').textContent
    await fireEvent.click(r.getByTestId('portfolio-zoom-in'))
    expect(r.getByTestId('portfolio-range-text').textContent).toBe(text)
    expect(r.getByTestId('portfolio-zoom-out').getAttribute('aria-disabled')).toBeNull()
    await fireEvent.click(r.getByTestId('portfolio-range-all'))
    expect(r.getByTestId('portfolio-zoom-out').getAttribute('aria-disabled')).toBe('true')
  })
})

describe('timeline region keyboard', () => {
  it('is a focusable labelled group with instructions', async () => {
    const r = await setup()
    const el = region(r)
    expect(el.getAttribute('role')).toBe('group')
    expect(el.getAttribute('tabindex')).toBe('0')
    expect(el.getAttribute('aria-label')).toMatch(/^Timeline, .+ – now$/)
    expect(document.getElementById(el.getAttribute('aria-describedby')).textContent).toBe('Left and right arrow keys pan, plus and minus zoom, End jumps to now.')
  })

  it('arrows pan (Now appears), End jumps back and keeps focus on the region, +/-/= zoom, Ctrl combos are ignored', async () => {
    const r = await setup()
    const el = region(r)
    el.focus()
    await key(el, 'ArrowLeft')
    expect(r.getByTestId('portfolio-now-button')).toBeTruthy()
    expect(r.getByTestId('portfolio-range-text').textContent).not.toMatch(/now$/)
    expect(pressed(r)).toEqual(['2w'])
    await key(el, 'End')
    expect(r.queryByTestId('portfolio-now-button')).toBeNull()
    expect(document.activeElement).toBe(el)
    await key(el, '+')
    expect(pressed(r)).toEqual([])
    const zoomedText = r.getByTestId('portfolio-range-text').textContent
    await key(el, '-', { ctrlKey: true })
    await key(el, '=', { metaKey: true })
    expect(r.getByTestId('portfolio-range-text').textContent).toBe(zoomedText)
    await key(el, '-')
    expect(r.getByTestId('portfolio-range-text').textContent).not.toBe(zoomedText)
  })

  it('handled keys are prevented, unrelated keys are not', async () => {
    const r = await setup()
    const el = region(r)
    const ev = (k) => { const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }); el.dispatchEvent(e); return e.defaultPrevented }
    expect(ev('ArrowLeft')).toBe(true)
    expect(ev('End')).toBe(true)
    expect(ev('Home')).toBe(false)
    expect(ev('a')).toBe(false)
  })

  it('Now button jumps to now and moves focus to the region', async () => {
    const r = await setup()
    await key(region(r), 'ArrowLeft')
    await fireEvent.click(r.getByTestId('portfolio-now-button'))
    await flushPromises()
    expect(r.queryByTestId('portfolio-now-button')).toBeNull()
    expect(document.activeElement).toBe(region(r))
  })

  it('rule: a row key still moves / collapses rows, a region key never reaches the row handler', async () => {
    const r = await setup()
    const group = r.container.querySelector('[data-testid="portfolio-group-row"]')
    group.focus()
    await key(group, 'ArrowLeft')
    expect(group.getAttribute('aria-expanded')).toBe('false')
    await key(group, 'ArrowRight')
    expect(group.getAttribute('aria-expanded')).toBe('true')
    await key(group, 'ArrowDown')
    expect(document.activeElement.getAttribute('data-testid')).toBe('portfolio-session-row')
    // arrows on the region pan; they never collapse or move a row
    const before = r.container.querySelectorAll('[data-pf-row]').length
    const el = region(r)
    el.focus()
    await key(el, 'ArrowLeft')
    await key(el, 'ArrowRight')
    expect(group.getAttribute('aria-expanded')).toBe('true')
    expect(r.container.querySelectorAll('[data-pf-row]').length).toBe(before)
    expect(document.activeElement).toBe(el)
    // a key from a control inside the region's ancestors (the Now button) does not pan
    const text = r.getByTestId('portfolio-range-text').textContent
    await key(r.getByTestId('portfolio-range-1w'), 'ArrowLeft')
    expect(r.getByTestId('portfolio-range-text').textContent).toBe(text)
  })
})

describe('scope and loading', () => {
  it('the first request covers the default view (one request) and no extra window is fetched on mount', async () => {
    await setup()
    expect(apiGet).toHaveBeenCalledTimes(1)
    const { since, until } = apiGet.mock.calls[0][1].params
    expect((until - since) / 86400).toBeGreaterThan(17)
  })

  it('a range button loads the missing history (All = three requests, no 90-day request)', async () => {
    const r = await setup()
    apiGet.mockClear()
    await fireEvent.click(r.getByTestId('portfolio-range-all'))
    await flushPromises()
    await new Promise((res) => setTimeout(res, 50))
    await flushPromises()
    expect(apiGet.mock.calls.length).toBe(3)
    for (const c of apiGet.mock.calls) expect((c[1].params.until - c[1].params.since) / 86400).toBeLessThanOrEqual(30.01)
  })
})
