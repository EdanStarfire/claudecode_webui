import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderWithStores } from '@/test-utils/render'
import PortfolioRows from '@/components/portfolio/PortfolioRows.vue'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { usePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { resetStatusSince } from '@/composables/usePortfolioStatusSince'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
import { apiGet } from '@/utils/api'

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: stub },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const H = 3600
const nowS = () => Date.now() / 1000
const P = (id, name) => ({ project_id: id, name, order: 0, session_ids: [], working_directory: `/w/${id}` })
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', order: 0, ...extra })
const api = (sessions) => ({ server_time: nowS(), since: 0, until: 1, sessions })
const A = (id, stints, extra = {}) => ({
  session_id: id, project_id: 'p1', created_at: nowS() - 10 * 86400, first_seen_at: nowS() - 10 * 86400,
  has_lifecycle_rows: true, stints, ...extra,
})

let errorSpy, warnSpy
beforeEach(() => {
  localStorage.clear()
  usePortfolioCollapse().collapsed.value = new Set()
  resetStatusSince()
  vi.clearAllMocks()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  expect(errorSpy).not.toHaveBeenCalled()
  expect(warnSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore(); warnSpy.mockRestore()
})

async function setup({ sessions, response, comp = PortfolioRows, props = { scope: 'all' } }) {
  if (response instanceof Error) apiGet.mockRejectedValue(response)
  else apiGet.mockResolvedValue(response ?? api([]))
  const r = renderWithStores(comp, { props, routes })
  // Set before the first await so the sessions are part of the initial render's base load.
  useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha')]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).appDataStatus = 'loaded'
  await r.router.isReady()
  await flushPromises()
  return { ...r, stints: usePortfolioStintsStore(r.pinia), sStore: useSessionStore(r.pinia) }
}
const row = (c, id) => c.querySelector(`[data-session-id="${id}"]`)
const track = (c, id) => row(c, id).querySelector('[data-testid="portfolio-track"]')

describe('PortfolioTrack', () => {
  it('draws one rect per merged stint with the right type, patterns defined once', async () => {
    const t = nowS()
    const { container } = await setup({
      sessions: [S('a', { state: 'paused' })],
      response: api([A('a', [
        { type: 'processing', start: t - 5 * H, end: t - 4 * H },
        { type: 'paused', start: t - 3 * H, end: null },
        { type: 'error', start: t - 2 * 86400, end: t - 2 * 86400 + 600, end_inferred: true },
      ])]),
    })
    const rects = Array.from(track(container, 'a').querySelectorAll('[data-stint]'))
    expect(rects.map((r) => r.dataset.type).sort()).toEqual(['error', 'paused', 'processing'])
    const vis = Array.from(track(container, 'a').querySelectorAll('.pf-stint'))
    expect(vis.find((r) => r.dataset.type === 'paused').getAttribute('style')).toMatch(/url\(#pf-pat-paused\)/)
    expect(vis.find((r) => r.dataset.type === 'error').getAttribute('style')).toMatch(/url\(#pf-pat-error\)/)
    expect(track(container, 'a').querySelector('[data-testid="portfolio-error-edge"]')).toBeTruthy()
    expect(container.querySelectorAll('[data-testid="portfolio-track-defs"]').length).toBe(1)
    expect(container.querySelectorAll('pattern').length).toBe(2)
    expect(rects.find((r) => r.dataset.type === 'error').dataset.tip).toMatch(/approx\. end/)
  })

  it('an open stint ends at the now line (AC3/AC9)', async () => {
    const t = nowS()
    const { container } = await setup({
      sessions: [S('a', { state: 'paused' })],
      response: api([A('a', [{ type: 'paused', start: t - 3 * H, end: null }])]),
    })
    const r = track(container, 'a').querySelector('.pf-stint')
    expect(r.dataset.open).toBe('true')
    const nowX = parseFloat(container.querySelector('[data-testid="portfolio-now-line"]').style.left)
    expect(parseFloat(r.getAttribute('x')) + parseFloat(r.getAttribute('width'))).toBeCloseTo(nowX, 0)
    expect(container.querySelector('[data-testid="portfolio-axis-now"]').textContent).toBe('Now')
  })

  it('end marker shape per status and the unread ring', async () => {
    const sessions = [
      S('proc', { is_processing: true }), S('pau', { state: 'paused' }), S('err', { state: 'error' }),
      S('idl'), S('stp', { state: 'terminated', last_activity_at: new Date(Date.now() - 3 * 86400000).toISOString() }),
    ]
    const { container, sStore } = await setup({ sessions, response: api(sessions.map((s) => A(s.session_id, []))) })
    const marker = (id) => row(container, id).querySelector('[data-testid="portfolio-end-marker"]')
    expect(Object.fromEntries(sessions.filter((s) => s.session_id !== 'stp').map((s) => [s.session_id, marker(s.session_id).dataset.shape])))
      .toEqual({ proc: 'filled', pau: 'half', err: 'triangle', idl: 'ring' })
    expect(marker('stp')).toBeNull()
    expect(container.querySelector('.pf-unread-ring')).toBeNull()
    sStore.isUnreviewed = (id) => id === 'stp' || id === 'idl'
    sStore.sessions = new Map(sStore.sessions)
    await flushPromises()
    // stopped + unread: unread overlay only, at last activity (not at now)
    const stp = marker('stp')
    expect(stp.dataset.shape).toBe('none')
    expect(stp.querySelector('.pf-unread-ring')).toBeTruthy()
    expect(stp.querySelector('.pf-m-ring')).toBeNull()
    const w = parseFloat(track(container, 'stp').getAttribute('width'))
    expect(parseFloat(stp.getAttribute('transform').match(/translate\(([\d.]+)/)[1])).toBeLessThan(w - 16)
    // idle + unread keeps the ring and adds the overlay at now
    expect(marker('idl').querySelector('.pf-unread-ring')).toBeTruthy()
    expect(marker('idl').querySelector('.pf-m-ring')).toBeTruthy()
  })

  it('marker is last in DOM order, has a row-colored halo, ends 16 px from the right and ignores the pointer', async () => {
    const t = nowS()
    const { container } = await setup({
      sessions: [S('a', { state: 'paused' })],
      response: api([A('a', [{ type: 'paused', start: t - 3 * H, end: null }])]),
    })
    const svg = track(container, 'a')
    const m = svg.querySelector('[data-testid="portfolio-end-marker"]')
    expect(svg.lastElementChild).toBe(m)
    const halo = m.querySelector('[data-testid="portfolio-marker-halo"]')
    expect(halo.getAttribute('r')).toBe('8')
    expect(m.getAttribute('transform')).toBe(`translate(${parseFloat(svg.getAttribute('width')) - 16} 17)`)
    const hit = svg.querySelector('[data-stint][data-open="true"]')
    expect(hit.dataset.tip).toBeTruthy()
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../PortfolioTrack.vue'), 'utf8')
    expect(src).toMatch(/\.pf-end-marker \{ pointer-events: none/)
    expect(src).toMatch(/\.pf-marker-halo \{ fill: var\(--pf-row-bg, var\(--pf-card\)\)/)
  })

  it('pulse ring only for processing / paused, motion only under no-preference', async () => {
    const sessions = [S('proc', { is_processing: true }), S('pau', { state: 'paused' }), S('err', { state: 'error' }), S('idl')]
    const { container } = await setup({ sessions, response: api(sessions.map((s) => A(s.session_id, []))) })
    const pulse = (id) => row(container, id).querySelector('[data-testid="portfolio-marker-pulse"]')
    expect(pulse('proc')).toBeTruthy()
    expect(pulse('pau')).toBeTruthy()
    expect(pulse('err')).toBeNull()
    expect(pulse('idl')).toBeNull()
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../PortfolioTrack.vue'), 'utf8')
    expect(src).toMatch(/\.pf-marker-pulse \{ fill: none; opacity: 0\.5; \}/)
    const [outside, inside] = src.split('@media (prefers-reduced-motion: no-preference)')
    expect(outside).not.toMatch(/animation:/)
    expect(inside).toMatch(/animation: pf-track-pulse/)
  })

  it('compact density: 12 px marker, 26 px rows', async () => {
    const sessions = [S('a', { is_processing: true })]
    const { container } = await setup({ sessions, response: api([A('a', [])]), props: { scope: 'all', density: 'compact' } })
    const svg = track(container, 'a')
    expect(svg.getAttribute('height')).toBe('26')
    expect(svg.querySelector('[data-testid="portfolio-marker-halo"]').getAttribute('r')).toBe('6')
    expect(container.querySelector('[data-testid="portfolio-rows"]').style.getPropertyValue('--pf-row-h')).toBe('26px')
  })

  it('T4: dotted lifeline for sessions without lifecycle rows, quiet tail only when stopped and quiet', async () => {
    const sessions = [S('rows', { state: 'terminated', last_activity_at: new Date(Date.now() - 3 * 86400000).toISOString() }), S('norows'), S('live')]
    const { container } = await setup({
      sessions,
      response: api([A('rows', []), A('norows', [], { has_lifecycle_rows: false }), A('live', [])]),
    })
    expect(track(container, 'norows').querySelector('[data-testid="portfolio-lifeline-dotted"]')).toBeTruthy()
    expect(track(container, 'norows').querySelector('[data-testid="portfolio-quiet-tail"]')).toBeNull()
    expect(track(container, 'rows').querySelector('[data-testid="portfolio-lifeline"]')).toBeTruthy()
    expect(track(container, 'rows').querySelector('[data-testid="portfolio-quiet-tail"]')).toBeTruthy()
    expect(track(container, 'live').querySelector('[data-testid="portfolio-quiet-tail"]')).toBeNull()
  })

  it('group bar is the priority union of its sessions', async () => {
    const t = nowS()
    const sessions = [S('a'), S('b')]
    const { container } = await setup({
      sessions,
      response: api([
        A('a', [{ type: 'processing', start: t - 6 * H, end: t - 1 * H }]),
        A('b', [{ type: 'error', start: t - 4 * H, end: t - 3 * H }]),
      ]),
    })
    const g = container.querySelector('[data-kind="group"]')
    const types = Array.from(g.querySelectorAll('[data-stint]')).map((r) => r.dataset.type)
    expect(types).toContain('error')
    expect(types).toContain('processing')
    expect(g.querySelector('.pf-stint').getAttribute('height')).toBe('8')
  })

  it('T7/AC22: after a reload the paused/error label age is the open stint age', async () => {
    const t = nowS()
    const { container } = await setup({
      sessions: [S('p', { state: 'paused', last_activity_at: new Date().toISOString() }), S('e', { state: 'error', last_activity_at: new Date().toISOString() })],
      response: api([
        A('p', [{ type: 'paused', start: t - 4 * 60, end: null }]),
        A('e', [{ type: 'error', start: t - 25 * 60, end: null }]),
      ]),
    })
    expect(row(container, 'p').querySelector('[data-testid="portfolio-label"]').textContent).toBe('paused · 4m')
    expect(row(container, 'e').querySelector('[data-testid="portfolio-label"]').textContent).toBe('error · 25m')
    expect(row(container, 'p').getAttribute('aria-label')).toMatch(/paused on you since .*1 stint in view/)
  })

  it('T6: a live flip draws a stint without any request to the stints endpoint', async () => {
    const { container, sStore } = await setup({ sessions: [S('a')], response: api([A('a', [])]) })
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(track(container, 'a').querySelectorAll('[data-stint]').length).toBe(0)
    sStore.sessions = new Map([['a', S('a', { is_processing: true })]])
    await flushPromises()
    const rects = track(container, 'a').querySelectorAll('[data-stint]')
    expect(rects.length).toBe(1)
    expect(rects[0].dataset.type).toBe('processing')
    expect(rects[0].dataset.open).toBe('true')
    sStore.sessions = new Map([['a', S('a', { state: 'paused', is_processing: false })]])
    await flushPromises()
    const types = Array.from(track(container, 'a').querySelectorAll('[data-stint]')).map((r) => r.dataset.type)
    expect(types.sort()).toEqual(['paused', 'processing'])
    expect(apiGet).toHaveBeenCalledTimes(1)
  })

  it('first sight at mount records nothing', async () => {
    const { container } = await setup({ sessions: [S('a', { is_processing: true })], response: api([A('a', [])]) })
    expect(track(container, 'a').querySelectorAll('[data-stint]').length).toBe(0)
  })

  it('503: rows stay usable, the notice offers Retry, the live overlay still draws (AC7/AC8)', async () => {
    const err = Object.assign(new Error('x'), { status: 503, data: { detail: { code: 'audit_unavailable' } } })
    const { container, sStore, getByTestId } = await setup({ sessions: [S('a')], response: err, comp: PortfolioView, props: {} })
    expect(getByTestId('portfolio-stints-notice').textContent).toMatch(/Timeline data unavailable/)
    expect(getByTestId('portfolio-stints-retry')).toBeTruthy()
    expect(row(container, 'a')).toBeTruthy()
    sStore.sessions = new Map([['a', S('a', { is_processing: true })]])
    await flushPromises()
    expect(track(container, 'a').querySelectorAll('[data-stint]').length).toBe(1)
  })

  it('413 bisects and still draws; a range that stays too large shows the notice (issue #2438)', async () => {
    const err = Object.assign(new Error('x'), { status: 413, data: { detail: { code: 'response_too_large', limit: 'stints' } } })
    apiGet.mockRejectedValueOnce(err).mockResolvedValueOnce(api([A('a', [])])).mockResolvedValueOnce(api([A('a', [])]))
    const r = renderWithStores(PortfolioView, { routes })
    await r.router.isReady()
    useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha')]])
    useSessionStore(r.pinia).sessions = new Map([['a', S('a')]])
    useUIStore(r.pinia).appDataStatus = 'loaded'
    await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(3)
    expect(r.queryByTestId('portfolio-stints-notice')).toBeNull()
  })

  it('413 on every piece shows the too-large notice with no Retry', async () => {
    const err = Object.assign(new Error('x'), { status: 413, data: { detail: { code: 'response_too_large', limit: 'sessions' } } })
    apiGet.mockRejectedValue(err)
    const r = renderWithStores(PortfolioView, { routes })
    await r.router.isReady()
    useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha')]])
    useSessionStore(r.pinia).sessions = new Map([['a', S('a')]])
    useUIStore(r.pinia).appDataStatus = 'loaded'
    await flushPromises()
    expect(r.getByTestId('portfolio-stints-notice').textContent).toMatch(/Too many stints for .*Pick a project/)
    expect(r.queryByTestId('portfolio-stints-retry')).toBeNull()
  })

  it('perf: 500 sessions x 40 stints stays bounded', async () => {
    const t = nowS()
    const sessions = Array.from({ length: 500 }, (_, i) => S(`s${i}`))
    const resp = api(sessions.map((s, i) => A(s.session_id, Array.from({ length: 40 }, (_, k) => ({
      type: ['processing', 'paused', 'error'][k % 3], start: t - (k + 1) * 3 * H, end: t - (k + 1) * 3 * H + 600 + i,
    })))))
    const t0 = performance.now()
    const { container } = await setup({ sessions, response: resp })
    const ms = performance.now() - t0
    const nodes = container.querySelectorAll('[data-stint]').length
    expect(nodes).toBeGreaterThan(0)
    expect(nodes).toBeLessThanOrEqual(500 * 40 + 100) // one rect per stint (+ the group bar)
    expect(ms).toBeLessThan(20000)
  }, 30000)
})

describe('PortfolioTrack motion and reconcile', () => {
  it('the marker pulse only exists inside prefers-reduced-motion: no-preference', async () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'PortfolioTrack.vue'), 'utf8')
    const outside = src.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}\n/, '')
    expect(src).toMatch(/@media \(prefers-reduced-motion: no-preference\)[\s\S]*animation: pf-track-pulse/)
    expect(outside).not.toMatch(/animation:/)
  })

  it('refetches the base when the tab becomes visible again (no periodic refetch)', async () => {
    await setup({ sessions: [S('a')], response: api([A('a', [])]) })
    expect(apiGet).toHaveBeenCalledTimes(1)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(2)
  })
})

describe('PortfolioTrack off-screen rows', () => {
  it('draw nothing until the row intersects (shared IntersectionObserver)', async () => {
    const cbs = []
    class IO {
      constructor(cb) { this.cb = cb; cbs.push(this) }
      observe(el) { this.els = [...(this.els || []), el] }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', IO)
    vi.resetModules()
    try {
      const t = nowS()
      const { container } = await setup({ sessions: [S('a')], response: api([A('a', [{ type: 'paused', start: t - 3 * H, end: null }])]) })
      expect(track(container, 'a').querySelectorAll('[data-stint]').length).toBe(0)
      const io = cbs[cbs.length - 1]
      io.cb(io.els.map((target) => ({ target, isIntersecting: true })))
      await flushPromises()
      expect(track(container, 'a').querySelectorAll('[data-stint]').length).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
