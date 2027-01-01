import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderWithStores } from '@/test-utils/render'
import PortfolioRows from '@/components/portfolio/PortfolioRows.vue'
import { PORTFOLIO_SELECTION } from '@/composables/usePortfolioSelection'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
import { api } from '@/utils/api'

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const NOW = Date.now()
const ago = (ms) => new Date(NOW - ms).toISOString()
const H = 3600000
const P = (id, name, order = 0) => ({ project_id: id, name, order, session_ids: [], working_directory: `/w/${id}` })
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', order: 0, ...extra })

let errorSpy, warnSpy
beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  expect(errorSpy).not.toHaveBeenCalled()
  expect(warnSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore(); warnSpy.mockRestore()
})

async function setup({ projects = [P('p1', 'Alpha')], sessions = [], scope = 'all', provide } = {}) {
  const r = renderWithStores(PortfolioRows, { props: { scope }, routes, provide })
  await r.router.isReady()
  const pStore = useProjectStore(r.pinia)
  const sStore = useSessionStore(r.pinia)
  const ui = useUIStore(r.pinia)
  pStore.projects = new Map(projects.map((p) => [p.project_id, p]))
  sStore.sessions = new Map(sessions.map((s) => [s.session_id, s]))
  await flushPromises()
  return { ...r, pStore, sStore, ui }
}
const rowOf = (c, id) => c.querySelector(`[data-session-id="${id}"]`)
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim()

describe('PortfolioRows', () => {
  it('renders a treegrid with group and session rows and the right labels', async () => {
    const { container, getByRole } = await setup({ sessions: [
      S('lead', { role: 'planner', last_activity_at: ago(2 * H) }),
      S('kid', { parent_overseer_id: 'lead', state: 'paused', last_activity_at: ago(3 * H) }),
      S('bad', { state: 'error', last_activity_at: ago(5 * H) }),
      S('off', { state: 'terminated', last_activity_at: ago(30 * H) }),
      S('run', { is_processing: true }),
      S('old', { last_activity_at: ago(6 * 24 * H) }),
    ] })
    expect(getByRole('treegrid', { name: 'Portfolio sessions' })).toBeTruthy()
    expect(text(rowOf(container, 'lead'))).toContain('— planner')
    expect(text(rowOf(container, 'lead'))).toContain('1 child')
    expect(text(rowOf(container, 'lead'))).toContain('2h ago')
    expect(text(rowOf(container, 'kid'))).toContain('paused · 3h')
    expect(text(rowOf(container, 'bad'))).toContain('error · 5h')
    expect(text(rowOf(container, 'off'))).toContain('stopped · 1d')
    expect(text(rowOf(container, 'run'))).toContain('processing')
    expect(text(rowOf(container, 'old'))).toContain('quiet 6d')
    expect(rowOf(container, 'kid').getAttribute('aria-level')).toBe('3')
    expect(rowOf(container, 'lead').getAttribute('aria-label')).toBe('lead, Idle, 2h ago')
  })

  it('dot shape per status, with hidden text; unread adds the overlay and text', async () => {
    const { container } = await setup({ sessions: [
      S('a', { is_processing: true }), S('b', { state: 'paused' }), S('c', { state: 'error' }),
      S('d'), S('e', { state: 'terminated' }),
      S('u', { last_completion_at: ago(H), read_through_at: ago(5 * H), finished_turn_count: 2, read_up_to: 1 }),
    ] })
    const shape = (id) => rowOf(container, id).querySelector('[data-testid="portfolio-status-dot"]').dataset.shape
    expect(['a', 'b', 'c', 'd', 'e'].map(shape)).toEqual(['filled', 'half', 'triangle', 'ring', 'square'])
    const u = rowOf(container, 'u')
    expect(u.querySelector('[data-testid="portfolio-status-dot"]').dataset.unread).toBe('true')
    expect(text(u)).toContain('Idle, unread')
    expect(text(u)).toContain('unread · 1h')
    expect(text(rowOf(container, 'c'))).toContain('Error')
  })

  it('tooltip is the latest message, absent when empty', async () => {
    const { container } = await setup({ sessions: [S('a', { latest_message: '  hello there ' }), S('b', { latest_message: '' })] })
    expect(rowOf(container, 'a').getAttribute('title')).toBe('hello there')
    expect(rowOf(container, 'b').hasAttribute('title')).toBe(false)
  })

  it('click map: row opens the session, caret and data-pf-no-open do not', async () => {
    const { container, router } = await setup({ sessions: [S('lead'), S('kid', { parent_overseer_id: 'lead' })] })
    await fireEvent.click(rowOf(container, 'kid'))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/session/kid')
    await router.push('/')
    const caret = rowOf(container, 'lead').querySelector('.pf-caret')
    expect(caret.getAttribute('aria-label')).toBe('Collapse lead')
    expect(caret.getAttribute('aria-expanded')).toBe('true')
    await fireEvent.click(caret)
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/')
    expect(rowOf(container, 'kid')).toBeNull()
    expect(rowOf(container, 'lead').getAttribute('aria-expanded')).toBe('false')
    const marked = document.createElement('span')
    marked.setAttribute('data-pf-no-open', '')
    rowOf(container, 'lead').appendChild(marked)
    await fireEvent.click(marked)
    expect(router.currentRoute.value.fullPath).toBe('/')
  })

  it('group row toggles on click and keeps state across live updates', async () => {
    const { container, getByRole, sStore } = await setup({ sessions: [S('a')] })
    const group = container.querySelector('[data-testid="portfolio-group-row"]')
    expect(group.getAttribute('aria-expanded')).toBe('true')
    await fireEvent.click(getByRole('button', { name: 'Collapse Alpha' }))
    expect(rowOf(container, 'a')).toBeNull()
    sStore.sessions = new Map([...sStore.sessions, ['b', S('b')]])
    await flushPromises()
    expect(container.querySelector('[data-testid="portfolio-group-row"]').getAttribute('aria-expanded')).toBe('false')
    expect(rowOf(container, 'b')).toBeNull()
    await fireEvent.keyDown(container.querySelector('[data-testid="portfolio-group-row"]'), { key: 'Enter' })
    expect(rowOf(container, 'b')).not.toBeNull()
  })

  it('keyboard: Enter opens, arrows move focus and collapse', async () => {
    const { container, router } = await setup({ sessions: [S('a'), S('kid', { parent_overseer_id: 'a' })] })
    const a = rowOf(container, 'a')
    a.focus()
    await fireEvent.keyDown(a, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rowOf(container, 'kid'))
    await fireEvent.keyDown(a, { key: 'ArrowLeft' })
    expect(rowOf(container, 'kid')).toBeNull()
    await fireEvent.keyDown(a, { key: 'Enter' })
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/session/a')
  })

  it('group summary shows coloured counts or the newest activity', async () => {
    const { container } = await setup({
      projects: [P('p1', 'Alpha'), P('p2', 'Beta', 1)],
      sessions: [S('a', { state: 'error' }), S('b', { state: 'paused' }), S('c', { project_id: 'p2', last_activity_at: ago(2 * H) })],
    })
    const [g1, g2] = container.querySelectorAll('[data-testid="portfolio-group-row"]')
    expect(g1.querySelector('[data-testid="portfolio-sum-error"]').getAttribute('title')).toBe('1 in error')
    expect(g1.querySelector('[data-testid="portfolio-sum-paused"]').textContent).toContain('Paused on you')
    expect(g1.querySelector('[data-testid="portfolio-sum-processing"]')).toBeNull()
    expect(g1.querySelector('[data-testid="portfolio-group-recent"]')).toBeNull()
    expect(text(g2)).toContain('2h ago')
  })

  it('live: state, label and hierarchy update from the store with no fetch (T5)', async () => {
    const { container, sStore } = await setup({ sessions: [S('a'), S('b')] })
    expect(rowOf(container, 'a').dataset.status).toBe('idle')
    sStore.sessions.set('a', S('a', { is_processing: true }))
    sStore.sessions.set('b', S('b', { state: 'error', parent_overseer_id: 'a' }))
    await flushPromises()
    expect(rowOf(container, 'a').dataset.status).toBe('processing')
    expect(rowOf(container, 'b').getAttribute('aria-level')).toBe('3')
    sStore.sessions.delete('b')
    await flushPromises()
    expect(rowOf(container, 'b')).toBeNull()
    expect(rowOf(container, 'a').querySelector('.pf-caret')).toBeNull()
    for (const m of Object.values(api)) expect(m).not.toHaveBeenCalled()
  })

  it('observed transition anchors the age (paused entered just now)', async () => {
    const { container, sStore } = await setup({ sessions: [S('a', { last_activity_at: ago(9 * H) })] })
    sStore.sessions.set('a', S('a', { state: 'paused', last_activity_at: ago(9 * H) }))
    await flushPromises()
    expect(text(rowOf(container, 'a'))).toContain('paused · 1m')
  })

  it('standalone default sort is Created (oldest first, then order, then id), independent of the overview sort', async () => {
    const { container, ui } = await setup({ sessions: [
      S('b', { name: 'Beta', order: 0, created_at: ago(1 * H) }), S('a', { name: 'Alpha', order: 1, created_at: ago(2 * H) }),
    ] })
    const order = () => Array.from(container.querySelectorAll('[data-testid="portfolio-session-row"]')).map((r) => r.dataset.sessionId)
    expect(order()).toEqual(['a', 'b'])
    ui.agentSort = 'alpha'; ui.agentSortDirection = 'desc'
    await flushPromises()
    expect(order()).toEqual(['a', 'b'])
  })

  it('"No project" group appears only when such sessions exist', async () => {
    const { container, sStore } = await setup({ sessions: [S('a')] })
    expect(container.textContent).not.toContain('No project')
    sStore.sessions.set('x', S('x', { project_id: null }))
    await flushPromises()
    expect(container.textContent).toContain('No project')
  })

  it('T9: an active selection context changes nothing but its checkboxes and data hooks', async () => {
    const base = await setup({ sessions: [S('lead'), S('kid', { parent_overseer_id: 'lead' })] })
    // The track's pixel positions follow the clock (issue #2436): compare the structure only.
    const norm = (h) => h.replace(/left: -?[\d.]+px/g, 'left: Npx').replace(/<!--v-if-->/g, '')
    const before = norm(base.container.innerHTML)
    base.unmount?.()
    const sel = await setup({
      sessions: [S('lead'), S('kid', { parent_overseer_id: 'lead' })],
      provide: { [PORTFOLIO_SELECTION]: { active: true, isSelected: () => true, stateOf: () => 'none', model: { shownIds: [] } } },
    })
    const after = norm(sel.container.innerHTML
      .replace(/<label [^>]*pf-check[\s\S]*?<\/label>/g, '')
      .replace(/ (data-selected|data-select-mode|aria-selected)="true"/g, ''))
    expect(after).toBe(before)
  })

  it('unread parity (T7): flag === sessionStore.isUnreviewed; no second predicate in portfolio files', async () => {
    const { container, sStore } = await setup({ sessions: [
      S('done', { last_completion_at: ago(H), read_through_at: ago(3 * H), finished_turn_count: 2, read_up_to: 1 }),
      S('seen', { last_completion_at: ago(3 * H), read_through_at: ago(H), finished_turn_count: 1, read_up_to: 1 }),
      S('busy', { is_processing: true, last_completion_at: ago(H), finished_turn_count: 1, read_up_to: 0 }),
      S('never', { last_completion_at: ago(H), finished_turn_count: 1, read_up_to: 0 }),
    ] })
    for (const id of ['done', 'seen', 'busy', 'never']) {
      const dot = rowOf(container, id).querySelector('[data-testid="portfolio-status-dot"]')
      expect(!!dot.dataset.unread).toBe(sStore.isUnreviewed(id))
    }
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', '..')
    const files = [
      ...readdirSync(path.join(src, 'components/portfolio')).filter((f) => f.endsWith('.vue')).map((f) => `components/portfolio/${f}`),
      'utils/portfolioStatus.js', 'utils/portfolioHierarchy.js', 'composables/usePortfolioStatusSince.js',
    ]
    for (const f of files) expect(readFileSync(path.join(src, f), 'utf8'), f).not.toMatch(/last_viewed_at/)
  })

  it('does not throw on garbage session data', async () => {
    const { container } = await setup({ sessions: [S('a', { parent_overseer_id: 5, name: null, latest_message: 7 }), { session_id: 'z' }] })
    expect(container.querySelectorAll('[data-testid="portfolio-session-row"]').length).toBe(2)
  })
})

describe('PortfolioRows scroller structure (issue #2436, AC4/AC1/AC24)', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  const rowsSrc = readFileSync(path.join(dir, 'PortfolioRows.vue'), 'utf8')
  const viewSrc = readFileSync(path.join(dir, 'PortfolioView.vue'), 'utf8')
  const rule = (src, sel) => {
    const m = src.match(new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))
    return m ? m[1] : ''
  }

  it('.pf-grid is the single scroller; .pf-timeline no longer scrolls', () => {
    const grid = rule(rowsSrc, '.pf-grid')
    expect(grid).toMatch(/overflow:\s*auto/)
    expect(grid).toMatch(/height:\s*100%/)
    expect(grid).toMatch(/--pf-track-min:\s*600px/)
    expect(rule(viewSrc, '.pf-timeline')).not.toMatch(/overflow:\s*auto/)
  })

  it('header is sticky top, name/activity cells are sticky, every row has the same min width', () => {
    expect(rule(rowsSrc, '.pf-grid .pf-header-row')).toMatch(/position:\s*sticky;\s*top:\s*0/)
    expect(rule(rowsSrc, '.pf-grid .pf-cell-name')).toMatch(/position:\s*sticky;\s*left:\s*0/)
    expect(rule(rowsSrc, '.pf-grid .pf-cell-activity')).toMatch(/position:\s*sticky;\s*right:\s*0/)
    expect(rule(rowsSrc, '.pf-grid .pf-row')).toMatch(/width:\s*max\(100%,\s*calc\(var\(--pf-name-w\) \+ var\(--pf-track-min\) \+ var\(--pf-act-w\)\)\)/)
  })

  it('phone widths stay 168/100 px', () => {
    expect(rowsSrc).toMatch(/--pf-name-w:\s*168px;\s*--pf-act-w:\s*100px/)
  })
})
