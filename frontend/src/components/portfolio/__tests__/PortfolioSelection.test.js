import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2458 (Portfolio P9, PR-A): selection mode through the real page, including the compatibility
// matrix of the plan (select mode on with a non-empty selection; each other feature keeps working and the
// selection is as stated). e2e: backend with the mock SDK (tests/e2e/portfolio-selection.spec.ts).
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const H = 3600000
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({
  session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: iso(Date.now() - H), ...extra,
})
const unread = (id, extra = {}) => sess(id, { last_completion_at: iso(Date.now() - H), last_viewed_at: iso(Date.now() - 3 * H), finished_turn_count: 1, read_up_to: 0, ...extra })
const P = (id, name, session_ids = [], extra = {}) => ({ project_id: id, name, session_ids, order: 0, ...extra })

let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
  api.post.mockResolvedValue({})
  api.put.mockResolvedValue({})
})
afterEach(() => {
  document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove())
  expect(errorSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore()
})

const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const tid = (id, root = document) => q(`[data-testid="${id}"]`, root)
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const groupRow = (kind, id) => qa(`[data-testid="portfolio-group-row"][data-group-kind="${kind}"]`).find((r) => !id || r.getAttribute('data-project-id') === id || r.getAttribute('data-group-key') === id)
const check = (id) => tid('portfolio-row-check', row(id))
const selected = () => qa('[data-testid="portfolio-session-row"][data-selected="true"]').map((r) => r.getAttribute('data-session-id'))
const bar = () => tid('portfolio-selection-bar')
const barVisible = () => !!bar() && bar().style.display !== 'none'
const countText = () => tid('portfolio-selection-count')?.textContent.trim()
const item = (key) => tid(`portfolio-menu-item-${key}`)
const toastTexts = () => qa('[data-testid="portfolio-toast"] .pf-toast-text').map((t) => t.textContent.replace(/\s+/g, ' ').trim())
const esc = async () => { await fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' }); await flushPromises() }

async function setup({ path = '/portfolio', projects, sessions, group = null } = {}) {
  if (group) { localStorage.setItem('webui-portfolio-group', group); __resetPortfolioViewOptions() }
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: path })
  await r.router.isReady()
  await r.router.push(path)
  const pStore = useProjectStore(r.pinia)
  const sStore = useSessionStore(r.pinia)
  const ui = useUIStore(r.pinia)
  pStore.projects = new Map((projects ?? [P('p1', 'Alpha', ['a', 'b', 'c', 'd'])]).map((p) => [p.project_id, p]))
  sStore.sessions = new Map((sessions ?? [sess('a'), sess('b'), sess('c'), sess('d', { state: 'terminated' })]).map((s) => [s.session_id, s]))
  ui.setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, pStore, sStore, ui }
}
const openMenu = async (el) => { await fireEvent.click(tid('portfolio-menu-button', el)); await flushPromises() }
const pick = async (el, key) => { await openMenu(el); await fireEvent.click(item(key)); await flushPromises() }
const openPanel = async () => { await fireEvent.click(tid('portfolio-options-button')); await flushPromises() }
const enter = async (id = 'a') => { await pick(row(id), 'select') }
const click = async (el, init = {}) => { await fireEvent.click(el, init); await flushPromises() }

describe('entry points', () => {
  it('no checkboxes and no bar outside select mode; the row menu Select enters it with that row selected', async () => {
    await setup()
    expect(qa('input[type="checkbox"]', tid('portfolio-rows'))).toHaveLength(0)
    expect(barVisible()).toBe(false)
    await enter('b')
    expect(barVisible()).toBe(true)
    expect(selected()).toEqual(['b'])
    expect(check('b').checked).toBe(true)
    expect(check('b').getAttribute('aria-label')).toBe('Select b')
    expect(check('a').checked).toBe(false)
    expect(countText()).toBe('1 selected')
  })

  it('project menu "Select all (N)" selects every shown session of the project, disabled at 0', async () => {
    await setup({ projects: [P('p1', 'Alpha', ['a', 'b']), P('p2', 'Beta', ['c'])], sessions: [sess('a'), sess('b'), sess('c', { project_id: 'p2' })] })
    await openMenu(groupRow('project', 'p1'))
    expect(item('select-all').textContent).toContain('Select all (2)')
    await click(item('select-all'))
    expect(selected()).toEqual(['a', 'b'])
    expect(countText()).toBe('2 selected')
  })

  it('"Select with children (N)" only for a row with children, collapsed descendants included; the entries ADD', async () => {
    await setup({ sessions: [sess('lead'), sess('k1', { parent_overseer_id: 'lead' }), sess('k2', { parent_overseer_id: 'lead' }), sess('x')], projects: [P('p1', 'Alpha', ['lead', 'k1', 'k2', 'x'])] })
    await fireEvent.click(tid('portfolio-caret', row('lead')))
    await flushPromises()
    expect(row('k1')).toBeNull()
    await openMenu(row('x'))
    expect(item('select-subtree')).toBeNull()
    await click(item('select'))
    await openMenu(row('lead'))
    expect(item('select-subtree').textContent).toContain('Select with children (3)')
    await click(item('select-subtree'))
    expect(countText()).toBe('4 selected')
    expect(selected()).toEqual(['lead', 'x'])
  })

  it('custom group menu "Select all (N)" selects that group\'s shown members', async () => {
    const proj = P('p1', 'Alpha', ['a', 'b', 'c'], { kanban_groups: [{ group_id: 'g1', name: 'One' }], kanban_group_assignments: { a: 'g1', b: 'g1' } })
    await setup({ projects: [proj], sessions: [sess('a'), sess('b'), sess('c')], group: 'custom' })
    await openMenu(groupRow('custom', 'cg:p1:g1'))
    expect(item('select-all').textContent).toContain('Select all (2)')
    await click(item('select-all'))
    expect(selected()).toEqual(['a', 'b'])
  })

  it('☰ Actions "Select sessions…" closes the panel and enters an empty select mode', async () => {
    await setup()
    await openPanel()
    await click(tid('portfolio-action-select'))
    expect(tid('portfolio-options-panel')).toBeNull()
    expect(barVisible()).toBe(true)
    expect(countText()).toBe('Select sessions')
    expect(tid('portfolio-selection-hint').textContent).toMatch(/Shift-click selects a range/)
    expect(tid('portfolio-selection-mark-read')).toBeNull()
    expect(tid('portfolio-selection-move')).toBeNull()
  })
})

describe('checkboxes, row click and range', () => {
  it('a row click toggles in select mode (no navigation); ⋯ and the caret never toggle; Space / Enter toggle', async () => {
    const r = await setup({ sessions: [sess('lead'), sess('k', { parent_overseer_id: 'lead' }), sess('x')], projects: [P('p1', 'Alpha', ['lead', 'k', 'x'])] })
    await enter('x')
    await click(row('lead'))
    expect(r.router.currentRoute.value.name).toBe('portfolio')
    expect(selected()).toEqual(['lead', 'x'])
    await click(row('lead'))
    expect(selected()).toEqual(['x'])
    await openMenu(row('lead'))
    expect(selected()).toEqual(['x'])
    await esc()
    await click(tid('portfolio-caret', row('lead')))
    expect(selected()).toEqual(['x'])
    await click(tid('portfolio-caret', row('lead')))
    row('k').focus()
    await fireEvent.keyDown(row('k'), { key: ' ' })
    expect(selected()).toEqual(['k', 'x'])
    await fireEvent.keyDown(row('k'), { key: 'Enter' })
    expect(selected()).toEqual(['x'])
    expect(r.router.currentRoute.value.name).toBe('portfolio')
  })

  it('the row click opens the turn panel again after Done (issue #2460)', async () => {
    const r = await setup()
    await enter('a')
    await click(tid('portfolio-selection-done'))
    expect(barVisible()).toBe(false)
    expect(qa('input[type="checkbox"]', tid('portfolio-rows'))).toHaveLength(0)
    await click(row('b'))
    expect(r.router.currentRoute.value.query.panel).toBe('b')
  })

  it('a checkbox click toggles (not the row), shift-click selects the range in display order, both directions', async () => {
    await setup({ sessions: ['a', 'b', 'c', 'd', 'e'].map((id) => sess(id)), projects: [P('p1', 'Alpha', ['a', 'b', 'c', 'd', 'e'])] })
    await enter('b')
    await click(check('b'))
    expect(selected()).toEqual([])
    await click(check('b'))
    expect(selected()).toEqual(['b'])
    await click(check('d'), { shiftKey: true })
    expect(selected()).toEqual(['b', 'c', 'd'])
    await click(check('a'), { shiftKey: true })
    expect(selected()).toEqual(['a', 'b', 'c', 'd'])
    // a shift click on an already selected row keeps the box in step with the state
    await click(check('c'), { shiftKey: true })
    expect(check('c').checked).toBe(true)
    expect(selected()).toContain('c')
  })

  it('a range covers the rows on screen only (collapsed members are skipped), the missing anchor falls back to the target', async () => {
    await setup({ sessions: [sess('lead'), sess('k', { parent_overseer_id: 'lead' }), sess('x'), sess('y')], projects: [P('p1', 'Alpha', ['lead', 'k', 'x', 'y'])] })
    await click(tid('portfolio-caret', row('lead')))
    await enter('lead')
    await click(row('y'), { shiftKey: true })
    expect(selected()).toEqual(['lead', 'x', 'y'])
    expect(countText()).toBe('3 selected')
  })

  it('group and header checkboxes are tri-state; they include members inside collapsed groups (D6)', async () => {
    await setup({ projects: [P('p1', 'Alpha', ['a', 'b']), P('p2', 'Beta', ['c', 'd'])], sessions: [sess('a'), sess('b'), sess('c', { project_id: 'p2' }), sess('d', { project_id: 'p2' })] })
    await enter('a')
    const g1 = () => tid('portfolio-group-check', groupRow('project', 'p1'))
    const g2 = () => tid('portfolio-group-check', groupRow('project', 'p2'))
    const head = () => tid('portfolio-header-check')
    expect(g1().indeterminate).toBe(true)
    expect(g1().getAttribute('data-check-state')).toBe('some')
    expect(g2().indeterminate).toBe(false)
    expect(head().indeterminate).toBe(true)
    await click(tid('portfolio-caret', groupRow('project', 'p2')))
    expect(row('c')).toBeNull()
    await click(g2())
    expect(g2().checked).toBe(true)
    expect(countText()).toBe('3 selected')
    await click(tid('portfolio-caret', groupRow('project', 'p2')))
    expect(selected()).toEqual(['a', 'c', 'd'])
    await click(g1())
    expect(g1().checked).toBe(true)
    expect(head().checked).toBe(true)
    await click(head())
    expect(countText()).toBe('Select sessions')
    expect(head().checked).toBe(false)
  })

  it('a group row body still collapses in select mode', async () => {
    await setup()
    await enter('a')
    await click(groupRow('project', 'p1'))
    expect(row('a')).toBeNull()
    expect(countText()).toBe('1 selected')
  })
})

describe('selection bar', () => {
  it('empty and selected content, Select all shown, Done clears and leaves select mode', async () => {
    await setup()
    await openPanel()
    await click(tid('portfolio-action-select'))
    expect(bar().getAttribute('aria-label')).toBe('Selection')
    expect(tid('portfolio-selection-count').getAttribute('aria-live')).toBe('polite')
    await click(tid('portfolio-selection-all'))
    expect(countText()).toBe('4 selected')
    expect(tid('portfolio-selection-all').disabled).toBe(true)
    expect(tid('portfolio-selection-hint')).toBeNull()
    await click(tid('portfolio-selection-done'))
    expect(barVisible()).toBe(false)
    await enter('a')
    expect(countText()).toBe('1 selected')
  })

  it('counts follow a live state change of a selected session (mark read button appears and goes)', async () => {
    const r = await setup({ sessions: [sess('a'), unread('b')] , projects: [P('p1', 'Alpha', ['a', 'b'])] })
    await enter('a')
    expect(tid('portfolio-selection-mark-read')).toBeNull()
    await click(row('b'))
    expect(tid('portfolio-selection-mark-read').textContent.trim()).toBe('Mark read 1')
    r.sStore.sessions.set('b', { ...r.sStore.sessions.get('b'), last_viewed_at: iso(Date.now()), read_up_to: 1 })
    r.sStore.sessions = new Map(r.sStore.sessions)
    await flushPromises()
    expect(tid('portfolio-selection-mark-read')).toBeNull()
  })

  it('hidden-by-filter note and Clear hidden; counts are selected AND shown', async () => {
    const r = await setup({ sessions: [sess('a'), sess('b'), unread('u')], projects: [P('p1', 'Alpha', ['a', 'b', 'u'])] })
    await enter('a')
    await click(row('u'))
    expect(countText()).toBe('2 selected')
    expect(tid('portfolio-selection-hidden')).toBeNull()
    await click(tid('portfolio-count-unread'))
    expect(countText()).toBe('1 selected')
    expect(tid('portfolio-selection-hidden').textContent).toMatch(/\+1 hidden by filter/)
    expect(tid('portfolio-selection-mark-read').textContent.trim()).toBe('Mark read 1')
    // a hidden session is never counted nor acted on: only the unread one is shown, 'a' stays selected
    await click(tid('portfolio-count-unread'))
    expect(countText()).toBe('2 selected')
    await click(tid('portfolio-count-unread'))
    await click(tid('portfolio-selection-clear-hidden'))
    expect(tid('portfolio-selection-hidden')).toBeNull()
    await click(tid('portfolio-count-unread'))
    expect(selected()).toEqual(['u'])
    expect(r.router.currentRoute.value.name).toBe('portfolio')
  })
})

describe('Mark unread N (issue #2617)', () => {
  const read = (id, extra = {}) => sess(id, { finished_turn_count: 1, read_up_to: 1, ...extra })
  it('marks the selected shown read sessions unread, counts the ones already unread, keeps the selection', async () => {
    const r = await setup({ sessions: [read('a'), read('b'), unread('u'), sess('c'), read('p', { is_processing: true })], projects: [P('p1', 'Alpha', ['a', 'b', 'u', 'c', 'p'])] })
    const spy = vi.spyOn(r.sStore, 'markUnread').mockResolvedValue()
    await enter('a')
    await click(tid('portfolio-selection-all'))
    expect(tid('portfolio-selection-mark-unread').textContent.trim()).toBe('Mark unread 2')
    expect(tid('portfolio-selection-mark-read').textContent.trim()).toBe('Mark read 1')
    await click(tid('portfolio-selection-mark-unread'))
    expect(spy.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b'])
    expect(toastTexts()).toContain('Marked 2 unread; 1 already unread')
    expect(countText()).toBe('5 selected')
  })

  it('is absent while nothing selected is read; a failure names the sessions', async () => {
    const r = await setup({ sessions: [unread('u'), read('a'), read('b')], projects: [P('p1', 'Alpha', ['u', 'a', 'b'])] })
    vi.spyOn(r.sStore, 'markUnread').mockImplementation(async (id) => { if (id === 'b') throw new Error('nope') })
    await enter('u')
    expect(tid('portfolio-selection-mark-unread')).toBeNull()
    await click(row('a')); await click(row('b'))
    await click(tid('portfolio-selection-mark-unread'))
    expect(toastTexts()).toContain('Marked 1 of 2 unread; 1 failed: b; 1 already unread')
    errorSpy.mockClear()
  })
})

describe('Mark read N', () => {
  it('marks the selected shown unread sessions, keeps the selection, names the count', async () => {
    const r = await setup({ sessions: [unread('a'), unread('b'), sess('c'), unread('p', { is_processing: true })], projects: [P('p1', 'Alpha', ['a', 'b', 'c', 'p'])] })
    const spy = vi.spyOn(r.sStore, 'markRead').mockResolvedValue()
    await enter('a')
    await click(tid('portfolio-selection-all'))
    expect(tid('portfolio-selection-mark-read').textContent.trim()).toBe('Mark read 2')
    await click(tid('portfolio-selection-mark-read'))
    expect(spy.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b'])
    expect(toastTexts()).toContain('Marked 2 read')
    expect(countText()).toBe('4 selected')
  })

  it('a partial failure is a persistent danger toast naming the sessions', async () => {
    const r = await setup({ sessions: [unread('a'), unread('b')], projects: [P('p1', 'Alpha', ['a', 'b'])] })
    vi.spyOn(r.sStore, 'markRead').mockImplementation(async (id) => { if (id === 'b') throw new Error('nope') })
    await enter('a')
    await click(tid('portfolio-selection-all'))
    await click(tid('portfolio-selection-mark-read'))
    expect(toastTexts()).toContain('Marked 1 of 2 read; 1 failed: b')
    expect(q('[data-testid="portfolio-toast"][data-kind="danger"], .pf-toast-danger')).toBeTruthy()
    errorSpy.mockClear()
  })
})

describe('Move to group', () => {
  const proj = (extra = {}) => P('p1', 'Alpha', ['a', 'b', 'c'], { kanban_groups: [{ group_id: 'g1', name: 'One' }, { group_id: 'g2', name: 'Two' }], kanban_group_assignments: { a: 'g1' }, ...extra })
  it('opens the shared menu (Unassigned + groups, the common current group omitted) and moves one by one', async () => {
    const r = await setup({ projects: [proj()], sessions: [sess('a'), sess('b'), sess('c')] })
    await enter('a')
    await click(row('c'))
    await click(tid('portfolio-selection-move'))
    expect(qa('[role="menuitem"]', q('.pf-menu')).map((e) => e.getAttribute('data-key'))).toEqual(['move:unassigned', 'move:g1', 'move:g2'])
    await click(item('move:g2'))
    expect(api.put.mock.calls.map(([u, b]) => [u, b.group_id])).toEqual([
      ['/api/projects/p1/sessions/a/kanban-group', 'g2'], ['/api/projects/p1/sessions/c/kanban-group', 'g2'],
    ])
    expect(toastTexts()).toContain('Moved 2 sessions to Two')
    expect(r.pStore.getProject('p1').kanban_group_assignments).toMatchObject({ a: 'g2', c: 'g2' })
    expect(countText()).toBe('2 selected')
  })

  it('is disabled with a visible reason: several projects, no groups, a project-less session', async () => {
    await setup({
      projects: [proj(), P('p2', 'Beta', ['d'])],
      sessions: [sess('a'), sess('b'), sess('c'), sess('d', { project_id: 'p2' }), sess('z', { project_id: undefined })],
    })
    await enter('a')
    expect(tid('portfolio-selection-move').disabled).toBe(false)
    await click(row('d'))
    expect(tid('portfolio-selection-move').disabled).toBe(true)
    expect(tid('portfolio-selection-move-reason').textContent).toMatch(/different projects/)
    await click(row('a'))
    expect(tid('portfolio-selection-move-reason').textContent).toMatch(/no custom groups/)
    await click(row('d'))
    await click(row('z'))
    expect(tid('portfolio-selection-move-reason').textContent).toMatch(/without a project/)
  })
})

// ---- compatibility matrix (plan T5): select mode on, a non-empty selection, the other features keep working ----
describe('compatibility matrix', () => {
  const three = () => ({
    projects: [P('p1', 'Alpha', ['a', 'b', 'c'], { kanban_groups: [{ group_id: 'g1', name: 'One' }], kanban_group_assignments: { a: 'g1' } })],
    sessions: [sess('a'), unread('b'), sess('c', { state: 'terminated' })],
  })
  const ptr = (el, type, x) => {
    const e = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(e, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: 10 })
    el.dispatchEvent(e)
  }

  it('status filter and search: rows restricted, selection intact, counts = selected AND shown', async () => {
    await setup(three())
    await enter('a')
    await click(row('c'))
    await click(tid('portfolio-count-stopped'))
    expect(row('a')).toBeNull()
    expect(countText()).toBe('1 selected')
    expect(tid('portfolio-selection-hidden').textContent).toMatch(/\+1 hidden by filter/)
    await click(tid('portfolio-count-stopped'))
    expect(countText()).toBe('2 selected')
    await openPanel()
    await fireEvent.update(tid('portfolio-search-input'), 'zz-no-match')
    await flushPromises()
    expect(tid('portfolio-empty')).toBeTruthy()
    expect(countText()).toBe('0 selected')
    expect(tid('portfolio-selection-hidden').textContent).toMatch(/\+2 hidden by filter/)
    await fireEvent.update(tid('portfolio-search-input'), '')
    await flushPromises()
    expect(countText()).toBe('2 selected')
  })

  it('grouping, sort and density: selection intact, tri-state recomputed', async () => {
    await setup(three())
    await enter('a')
    await openPanel()
    for (const key of ['status', 'custom', 'none', 'project']) {
      await fireEvent.click(tid(`portfolio-view-group-${key}`))
      await flushPromises()
      expect(selected()).toEqual(['a'])
      expect(countText()).toBe('1 selected')
    }
    await fireEvent.click(tid('portfolio-view-group-status'))
    await flushPromises()
    const states = qa('[data-testid="portfolio-group-check"]').map((c) => c.getAttribute('data-check-state'))
    expect(states).toContain('all')
    for (const key of ['name', 'activity']) { await fireEvent.click(tid(`portfolio-view-sort-${key}`)); await flushPromises(); expect(selected()).toEqual(['a']) }
    await fireEvent.click(tid('portfolio-view-density-compact'))
    await flushPromises()
    expect(selected()).toEqual(['a'])
  })

  it('collapse all / expand all: selection intact, a collapsed group with part selected is indeterminate', async () => {
    await setup(three())
    await enter('a')
    await openPanel()
    await click(tid('portfolio-collapse-all'))
    expect(row('a')).toBeNull()
    expect(tid('portfolio-group-check', groupRow('project', 'p1')).indeterminate).toBe(true)
    expect(countText()).toBe('1 selected')
    await click(tid('portfolio-expand-all'))
    expect(selected()).toEqual(['a'])
  })

  it('menus and the ☰ panel open and close normally in select mode; Select entries ADD; Open navigates away', async () => {
    const r = await setup(three())
    await enter('a')
    await pick(row('b'), 'select')
    expect(selected()).toEqual(['a', 'b'])
    await openMenu(row('a'))
    expect(tid('portfolio-menu')).toBeTruthy()
    await esc()
    expect(tid('portfolio-menu')).toBeNull()
    expect(barVisible()).toBe(true)
    await openPanel()
    expect(tid('portfolio-options-panel')).toBeTruthy()
    await click(tid('portfolio-options-button'))
    expect(tid('portfolio-options-panel')).toBeNull()
    await pick(row('a'), 'open')
    expect(r.router.currentRoute.value.name).toBe('session')
  })

  it('zoom, range buttons, Now, Ctrl-wheel and a track drag never change the selection', async () => {
    await setup(three())
    await enter('a')
    await click(row('b'))
    const before = selected()
    await click(tid('portfolio-zoom-in'))
    await click(tid('portfolio-zoom-out'))
    if (tid('portfolio-range-1w')) await click(tid('portfolio-range-1w'))
    await click(tid('portfolio-zoom-in'))
    if (tid('portfolio-now-button')) await click(tid('portfolio-now-button'))
    const cell = q('.pf-cell-track', row('c'))
    await fireEvent.wheel(cell, { ctrlKey: true, deltaY: -100 })
    await fireEvent.keyDown(tid('portfolio-time-controls') || document.body, { key: 'ArrowLeft' })
    ptr(cell, 'pointerdown', 100)
    ptr(cell, 'pointermove', 140)
    ptr(cell, 'pointerup', 140)
    cell.click()
    await flushPromises()
    expect(selected()).toEqual(before)
    // a plain click on the track (no drag) is a row click: it toggles
    cell.click()
    await flushPromises()
    expect(selected()).toEqual([...before, 'c'])
  })

  it('scope change keeps select mode and prunes ids outside the new scope', async () => {
    const r = await setup({ projects: [P('p1', 'Alpha', ['a']), P('p2', 'Beta', ['b'])], sessions: [sess('a'), sess('b', { project_id: 'p2' })] })
    await enter('a')
    await click(row('b'))
    expect(countText()).toBe('2 selected')
    await r.router.push('/portfolio?project=p2')
    await flushPromises()
    expect(barVisible()).toBe(true)
    expect(countText()).toBe('1 selected')
    expect(selected()).toEqual(['b'])
    await r.router.push('/portfolio')
    await flushPromises()
    expect(countText()).toBe('1 selected')
  })

  it('theme change keeps the selection (tokens only)', async () => {
    await setup(three())
    await enter('a')
    for (const theme of ['dark', 'sensitive-light', 'sensitive-dark', 'light']) {
      document.documentElement.setAttribute('data-bs-theme', theme)
      await flushPromises()
      expect(selected()).toEqual(['a'])
    }
    document.documentElement.removeAttribute('data-bs-theme')
  })

  it('a deleted or removed selected session is pruned silently; select mode stays when the set empties', async () => {
    const r = await setup(three())
    await enter('a')
    await click(row('b'))
    const next = new Map(r.sStore.sessions)
    next.delete('b')
    r.sStore.sessions = next
    r.pStore.projects.get('p1').session_ids = ['a', 'c']
    await flushPromises()
    expect(countText()).toBe('1 selected')
    const next2 = new Map(r.sStore.sessions)
    next2.delete('a')
    r.sStore.sessions = next2
    await flushPromises()
    expect(barVisible()).toBe(true)
    expect(countText()).toBe('Select sessions')
  })

  it('a fetchSessions merge (in place, never an empty map) does not prune a selection; a session the backend dropped is pruned', async () => {
    const r = await setup(three())
    await enter('a')
    await click(row('b'))
    const all = ['a', 'b', 'c'].map((id) => ({ ...r.sStore.sessions.get(id), name: `${id}-renamed` }))
    api.get.mockImplementation(async (url) => (url === '/api/sessions' ? { sessions: all } : { stopped_session_ids: [], processing_session_ids: [] }))
    await r.sStore.fetchSessions()
    await flushPromises()
    expect(countText()).toBe('2 selected')
    expect(row('a').getAttribute('aria-label')).toContain('a-renamed')
    api.get.mockImplementation(async (url) => (url === '/api/sessions' ? { sessions: all.filter((s) => s.session_id !== 'b') } : {}))
    await r.sStore.fetchSessions()
    await flushPromises()
    expect(countText()).toBe('1 selected')
  })

  it('a confirmation (Rename group) swaps the bar; the selection survives Cancel and Confirm', async () => {
    const r = await setup({ ...three(), group: 'custom' })
    await enter('a')
    await click(row('b'))
    await pick(groupRow('custom', 'cg:p1:g1'), 'rename-group')
    expect(barVisible()).toBe(false)
    expect(tid('portfolio-confirm')).toBeTruthy()
    await click(tid('portfolio-confirm-cancel'))
    expect(barVisible()).toBe(true)
    expect(countText()).toBe('2 selected')
    await pick(groupRow('custom', 'cg:p1:g1'), 'rename-group')
    await fireEvent.update(tid('portfolio-confirm-field-name'), 'Renamed')
    await click(tid('portfolio-confirm-go'))
    expect(barVisible()).toBe(true)
    expect(countText()).toBe('2 selected')
    expect(r.pStore.getProject('p1')).toBeTruthy()
  })

  it('toasts keep their own stack while the bar is shown', async () => {
    const r = await setup(three())
    vi.spyOn(r.sStore, 'markRead').mockResolvedValue()
    await enter('b')
    await click(tid('portfolio-selection-mark-read'))
    expect(toastTexts()).toContain('Marked 1 read')
    expect(barVisible()).toBe(true)
  })

  it('leaving the page clears select mode and the selection', async () => {
    const r = await setup(three())
    await enter('a')
    await r.router.push('/')
    await flushPromises()
    await r.router.push('/portfolio')
    await flushPromises()
    expect(barVisible()).toBe(false)
    expect(qa('input[type="checkbox"]', tid('portfolio-rows'))).toHaveLength(0)
  })

  it('history rebuild, stints notice and window loading are unaffected: no console error, no extra request', async () => {
    await setup(three())
    await enter('a') // opening the row menu asks for the resource / link count (#2593)
    const calls = apiGet.mock.calls.length
    await click(row('b'))
    expect(apiGet.mock.calls.length).toBe(calls)
    expect(api.post).not.toHaveBeenCalled()
  })
})
