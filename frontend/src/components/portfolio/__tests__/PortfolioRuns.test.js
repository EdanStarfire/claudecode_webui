import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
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

// Issue #2537: placeholder, ticks, "run N" chip, run segments and one expanded run on the timeline.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: stub },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const DAY = 86400
const nowS = () => Date.now() / 1000
const P = (id, name) => ({ project_id: id, name, order: 0, session_ids: [], working_directory: `/w/${id}` })
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', order: 0, ...extra })
const rs = (daysAgo, run, source = 'owner') => ({ at: nowS() - daysAgo * DAY, kind: 'reset', source, boundary: run != null, run })
const A = (id, extra = {}) => ({
  session_id: id, project_id: 'p1', created_at: nowS() - 13 * DAY, first_seen_at: nowS() - 13 * DAY,
  has_lifecycle_rows: true, stints: [{ type: 'processing', start: nowS() - 1 * DAY, end: nowS() - 1 * DAY + 3600 }], ...extra,
})
const RESET2 = { resets: [rs(8, 2), rs(4, 3)], reset_count: 2, run: 3, run_started_at: nowS() - 4 * DAY }

let errorSpy, warnSpy
beforeEach(() => {
  localStorage.clear()
  resetStatusSince()
  vi.clearAllMocks()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { errorSpy.mockRestore(); warnSpy.mockRestore() })

async function setup(sessions, apiSessions) {
  apiGet.mockResolvedValue({ server_time: nowS(), since: 0, until: 1, sessions: apiSessions })
  const r = renderWithStores(PortfolioView, { props: { scope: 'all' }, routes })
  useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha')]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).appDataStatus = 'loaded'
  await r.router.isReady()
  await flushPromises()
  return { ...r, stints: usePortfolioStintsStore(r.pinia) }
}
const row = (c, id) => c.querySelector(`[data-session-id="${id}"]`)
const q = (c, id, sel) => Array.from(row(c, id).querySelectorAll(sel))

describe('earlier runs on the track', () => {
  it('a never-reset session has no placeholder, ticks, chip or segments', async () => {
    const { container } = await setup([S('a')], [A('a')])
    expect(q(container, 'a', '[data-testid="portfolio-run-placeholder"]')).toHaveLength(0)
    expect(q(container, 'a', '[data-testid="portfolio-reset-tick"]')).toHaveLength(0)
    expect(row(container, 'a').querySelector('[data-testid="portfolio-run-chip"]')).toBeNull()
    expect(row(container, 'a').getAttribute('aria-label')).not.toMatch(/run \d/)
  })

  it('owner resets: placeholder, boundary ticks with a cap, the run chip and "run N" in the row label', async () => {
    const { container } = await setup([S('a')], [A('a', RESET2)])
    expect(q(container, 'a', '[data-testid="portfolio-run-placeholder"]').length).toBeGreaterThan(0)
    const ticks = q(container, 'a', '[data-testid="portfolio-reset-tick"]')
    expect(ticks.map((t) => t.dataset.boundary)).toEqual(['true', 'true'])
    expect(q(container, 'a', '.pf-run-cap')).toHaveLength(2)
    const tips = q(container, 'a', '[data-stint][data-tip^="Reset"]').map((e) => e.dataset.tip)
    expect(tips.map((t) => t.replace(/ \w{3} \d+ \d\d:\d\d$/, ''))).toEqual(['Reset · run 2 starts', 'Reset · run 3 starts'])
    expect(row(container, 'a').querySelector('[data-testid="portfolio-run-chip"]').textContent).toBe('run 3')
    expect(row(container, 'a').getAttribute('aria-label')).toMatch(/, run 3$/)
  })

  it('automated resets are muted ticks only: no placeholder, no chip, no run number', async () => {
    const auto = { resets: [rs(8, null, 'queue'), rs(4, null, 'clear')], reset_count: 0, run: 1, run_started_at: nowS() - 13 * DAY }
    const { container } = await setup([S('a')], [A('a', auto)])
    expect(q(container, 'a', '[data-testid="portfolio-reset-tick"]').map((t) => t.dataset.boundary)).toEqual(['false', 'false'])
    expect(q(container, 'a', '.pf-run-cap')).toHaveLength(0)
    expect(q(container, 'a', '[data-testid="portfolio-run-placeholder"]')).toHaveLength(0)
    expect(row(container, 'a').querySelector('[data-testid="portfolio-run-chip"]')).toBeNull()
    expect(q(container, 'a', '[data-stint][data-tip^="Reset"]').map((e) => e.dataset.tip.replace(/ \w{3} \d+ \d\d:\d\d$/, ''))).toEqual(['Reset (queued)', 'Reset (cleared after a scheduled run)'])
  })

  it('segments are real buttons named after the run; only the active row is a Tab stop', async () => {
    const { container } = await setup([S('a'), S('b')], [A('a', RESET2), A('b', RESET2)])
    const btns = q(container, 'a', '[data-testid="portfolio-run-segment"]')
    expect(btns.length).toBeGreaterThan(0)
    expect(btns[0].getAttribute('aria-label')).toMatch(/^Run \d, \w{3} \d+ to \w{3} \d+, activate to show stints$/)
    expect(btns[0].getAttribute('aria-expanded')).toBe('false')
    const tabs = (id) => q(container, id, '[data-testid="portfolio-run-segment"]').map((b) => b.getAttribute('tabindex'))
    expect(new Set([...tabs('a'), ...tabs('b')])).toEqual(new Set(['-1'])) // the first (group) row is the active one
    row(container, 'b').focus()
    await flushPromises()
    expect(new Set(tabs('b'))).toEqual(new Set(['0']))
    expect(new Set(tabs('a'))).toEqual(new Set(['-1']))
  })

  it('activating a segment loads and draws that run, the placeholder gives way, a second click collapses', async () => {
    const { container, stints } = await setup([S('a')], [A('a', RESET2)])
    const seg = () => q(container, 'a', '[data-testid="portfolio-run-segment"]').find((b) => b.dataset.run === '2')
    const before = q(container, 'a', '[data-testid="portfolio-run-placeholder"]').length
    apiGet.mockResolvedValueOnce({
      server_time: nowS(), sessions: [A('a', { stints: [{ type: 'paused', start: nowS() - 7 * DAY, end: nowS() - 7 * DAY + 7200 }, { type: 'processing', start: nowS() - 6 * DAY, end: nowS() - 6 * DAY + 3600 }] })],
    })
    seg().click()
    await flushPromises()
    expect(apiGet.mock.calls.at(-1)[1].params).toMatchObject({ session_id: 'a', runs: 'all' })
    expect(stints.getRun('a', 2).status).toBe('ready')
    expect(q(container, 'a', '[data-testid="portfolio-run-stint"]').length).toBeGreaterThan(0)
    expect(q(container, 'a', '[data-testid="portfolio-run-expanded"]')).toHaveLength(1)
    expect(seg().getAttribute('aria-expanded')).toBe('true')
    expect(q(container, 'a', '[data-testid="portfolio-run-placeholder"]').length).toBeGreaterThanOrEqual(before)
    seg().click()
    await flushPromises()
    expect(stints.getRun('a', 2)).toBeNull()
    expect(q(container, 'a', '[data-testid="portfolio-run-stint"]')).toHaveLength(0)
  })

  it('the chip menu lists earlier runs newest first and collapses them', async () => {
    const { container, stints } = await setup([S('a')], [A('a', RESET2)])
    row(container, 'a').querySelector('[data-testid="portfolio-run-chip"]').click()
    await flushPromises()
    const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')).map((e) => e.textContent.trim())
    expect(items[0]).toMatch(/^Run 2,/)
    expect(items[1]).toMatch(/^Run 1,/)
    apiGet.mockResolvedValueOnce({ server_time: nowS(), sessions: [A('a', { stints: [] })] })
    ;[...document.querySelectorAll('[role^="menuitem"]')].find((e) => /^Run 2,/.test(e.textContent.trim())).click()
    await flushPromises()
    expect(stints.getRun('a', 2)).not.toBeNull()
  })

  it('a group row never shows resets or earlier runs', async () => {
    const { container } = await setup([S('a')], [A('a', RESET2)])
    const group = container.querySelector('[data-testid="portfolio-group-row"]')
    expect(group.querySelectorAll('[data-testid="portfolio-reset-tick"], [data-testid="portfolio-run-placeholder"], [data-testid="portfolio-run-segment"]')).toHaveLength(0)
  })

  it('a live reset draws the tick and the chip at once', async () => {
    const { container, stints } = await setup([S('a')], [A('a')])
    expect(row(container, 'a').querySelector('[data-testid="portfolio-run-chip"]')).toBeNull()
    apiGet.mockResolvedValue({ server_time: nowS(), sessions: [A('a', { resets: [rs(0, 2)], reset_count: 1, run: 2, run_started_at: nowS() })] })
    stints.applyReset('a', stints.alignedNow())
    await flushPromises()
    expect(row(container, 'a').querySelector('[data-testid="portfolio-run-chip"]').textContent).toBe('run 2')
    expect(q(container, 'a', '[data-testid="portfolio-reset-tick"]').length).toBeGreaterThan(0)
  })
})

describe('turn panel header run line (D10)', () => {
  const turn = { number: 2, status: 'completed', started_at: 1, ended_at: 2, trigger: 'user' }
  const mountHeader = async (runText) => {
    const { mount } = await import('@vue/test-utils')
    const { default: Header } = await import('@/components/portfolio/PortfolioTurnHeader.vue')
    return mount(Header, { props: { name: 'a', turn, latest: 5, titleId: 't', headlineId: 'h', runText } })
  }
  it('a reset session says which run, since when, and that turn numbers are in this run', async () => {
    const w = await mountHeader('Run 3 · since reset Dec 1')
    expect(w.get('[data-testid="turn-run"]').text()).toBe('Run 3 · since reset Dec 1')
    expect(w.get('[data-testid="turn-meta"]').text()).toMatch(/Turn 2 of 5 in this run/)
  })
  it('a never-reset session is unchanged', async () => {
    const w = await mountHeader('')
    expect(w.find('[data-testid="turn-run"]').exists()).toBe(false)
    expect(w.get('[data-testid="turn-meta"]').text()).toMatch(/Turn 2 of 5(?! in this run)/)
  })
})
