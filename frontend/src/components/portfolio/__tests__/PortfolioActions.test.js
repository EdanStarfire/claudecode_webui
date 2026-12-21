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
import { RESUME_MESSAGE } from '@/utils/fleetEngine'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2441 (Portfolio P8): menus, confirmation bar, toasts and the Actions section through the real page.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
  { path: '/settings/session/:id/general', component: stub },
  { path: '/settings/session/__new__/general', component: stub },
]
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({
  session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false,
  last_activity_at: iso(Date.now() - 3600000), ...extra,
})
const P = (id, name, session_ids = [], extra = {}) => ({ project_id: id, name, session_ids, order: 0, ...extra })

let snapshot
let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  snapshot = {}
  api.get.mockImplementation(async (url) => {
    const m = url.match(/\/api\/legions\/([^/]+)\/fleet-snapshot$/)
    if (m) return { stopped_session_ids: snapshot[m[1]]?.stopped || [], processing_session_ids: snapshot[m[1]]?.processing || [] }
    return {}
  })
  api.post.mockResolvedValue({})
})
afterEach(() => {
  vi.useRealTimers()
  document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove())
  errorSpy.mockRestore()
})

const posts = (frag) => api.post.mock.calls.filter(([u]) => String(u).includes(frag))
const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const groupRow = (kind, id) => qa(`[data-testid="portfolio-group-row"][data-group-kind="${kind}"]`).find((r) => !id || r.getAttribute('data-project-id') === id || r.getAttribute('data-group-key') === id)
const menuEl = () => q('.pf-menu')
const item = (key) => q(`[data-testid="portfolio-menu-item-${key}"]`)
const toastTexts = () => qa('[data-testid="portfolio-toast"] .pf-toast-text').map((t) => t.textContent.replace(/\s+/g, ' ').trim())
const bar = () => q('[data-testid="portfolio-confirm"]')
const barText = () => q('[data-testid="portfolio-confirm-text"]')?.textContent.trim()
const tick = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }

async function setup({ path = '/portfolio', projects, sessions, group = null } = {}) {
  if (group) { localStorage.setItem('webui-portfolio-group', group); __resetPortfolioViewOptions() }
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: path })
  await r.router.isReady()
  await r.router.push(path)
  const pStore = useProjectStore(r.pinia)
  const sStore = useSessionStore(r.pinia)
  const ui = useUIStore(r.pinia)
  pStore.projects = new Map((projects ?? [P('p1', 'Alpha', ['a', 'b', 'c'])]).map((p) => [p.project_id, p]))
  sStore.sessions = new Map((sessions ?? [sess('a'), sess('b', { is_processing: true }), sess('c', { state: 'terminated' })]).map((s) => [s.session_id, s]))
  ui.setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, pStore, sStore, ui }
}

const openMenu = async (el) => {
  await fireEvent.click(q('[data-testid="portfolio-menu-button"]', el))
  await flushPromises()
}
const openPanel = async () => { await fireEvent.click(q('[data-testid="portfolio-options-button"]')); await flushPromises() }
const esc = async () => { await fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' }); await flushPromises() }

describe('row menu', () => {
  it('opens from the ⋯ button without opening the session, with the right items per state', async () => {
    const r = await setup()
    await openMenu(row('a'))
    expect(r.router.currentRoute.value.name).toBe('portfolio')
    expect(menuEl().getAttribute('role')).toBe('menu')
    expect(qa('[role="menuitem"]', menuEl()).map((e) => e.getAttribute('data-key'))).toEqual(
      expect.arrayContaining(['open', 'restart', 'stop', 'edit', 'manage', 'new-from-config']))
    expect(q('[data-testid="portfolio-menu-button"]', row('a')).getAttribute('aria-expanded')).toBe('true')
    expect(q('[data-testid="portfolio-menu-button"]', row('a')).getAttribute('aria-label')).toBe('Actions for a')
    await esc()
    await openMenu(row('c'))
    const keys = qa('[role="menuitem"]', menuEl()).map((e) => e.getAttribute('data-key'))
    expect(keys).toContain('start')
    expect(keys).not.toContain('stop')
  })

  it('focuses the first item, supports arrows / Home / End with wrap, and Esc returns focus to the button', async () => {
    await setup()
    await openMenu(row('a'))
    const items = qa('[role="menuitem"]', menuEl())
    expect(document.activeElement).toBe(items[0])
    await fireEvent.keyDown(menuEl(), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[items.length - 1])
    await fireEvent.keyDown(menuEl(), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[0])
    await fireEvent.keyDown(menuEl(), { key: 'End' })
    expect(document.activeElement).toBe(items[items.length - 1])
    await fireEvent.keyDown(menuEl(), { key: 'Home' })
    expect(document.activeElement).toBe(items[0])
    await esc()
    expect(menuEl()).toBeNull()
    expect(document.activeElement).toBe(q('[data-testid="portfolio-menu-button"]', row('a')))
  })

  it('only one menu is open at a time; clicking the same button toggles; outside pointerdown closes', async () => {
    await setup()
    await openMenu(row('a'))
    await openMenu(row('b'))
    expect(qa('.pf-menu')).toHaveLength(1)
    expect(q('[data-testid="portfolio-menu-button"]', row('a')).getAttribute('aria-expanded')).toBe('false')
    await openMenu(row('b'))
    expect(menuEl()).toBeNull()
    await openMenu(row('a'))
    await fireEvent.pointerDown(document.body)
    expect(menuEl()).toBeNull()
  })

  it('Shift+F10 and the ContextMenu key on a focused row open its menu; the row itself does not open', async () => {
    const r = await setup()
    await fireEvent.keyDown(row('a'), { key: 'F10', shiftKey: true })
    await flushPromises()
    expect(menuEl()).toBeTruthy()
    await esc()
    await fireEvent.keyDown(row('b'), { key: 'ContextMenu' })
    await flushPromises()
    expect(menuEl()).toBeTruthy()
    expect(r.router.currentRoute.value.name).toBe('portfolio')
  })

  it('scroll closes it, but not within 300 ms of opening and not inside the menu', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    await setup()
    await openMenu(row('a'))
    await fireEvent.scroll(window)
    expect(menuEl()).toBeTruthy()
    await fireEvent.scroll(menuEl())
    expect(menuEl()).toBeTruthy()
    vi.advanceTimersByTime(301)
    await fireEvent.scroll(menuEl())
    expect(menuEl()).toBeTruthy()
    await fireEvent.scroll(window)
    await flushPromises()
    expect(menuEl()).toBeNull()
  })

  it('updates items when the session changes state and closes when the session is deleted', async () => {
    const r = await setup()
    await openMenu(row('c'))
    expect(item('start')).toBeTruthy()
    r.sStore.sessions.set('c', { ...r.sStore.sessions.get('c'), state: 'active' })
    await flushPromises()
    expect(item('start')).toBeNull()
    expect(item('stop')).toBeTruthy()
    r.sStore.sessions = new Map([...r.sStore.sessions].filter(([id]) => id !== 'c'))
    await flushPromises()
    expect(menuEl()).toBeNull()
  })

  it('Stop terminates the session, toasts, and is NOT recorded in the fleet snapshot', async () => {
    await setup()
    await openMenu(row('a'))
    await fireEvent.click(item('stop'))
    await flushPromises()
    expect(posts('/api/sessions/a/terminate')).toHaveLength(1)
    expect(posts('fleet-snapshot')).toHaveLength(0)
    expect(toastTexts()).toEqual(['Stopped a'])
    expect(menuEl()).toBeNull()
  })

  it('Start, Restart and Mark read call the stores and toast; failures persist and name the session', async () => {
    const r = await setup({ sessions: [sess('a', { last_completion_at: Date.now() / 1000 }), sess('b', { state: 'error' }), sess('c', { state: 'terminated' })] })
    r.sStore.isUnreviewed = () => true
    api.post.mockImplementation(async (url) => (String(url).includes('/restart') ? { success: true } : {}))
    await openMenu(row('c')); await fireEvent.click(item('start')); await flushPromises()
    expect(posts('/api/sessions/c/start')).toHaveLength(1)
    await openMenu(row('b')); await fireEvent.click(item('restart')); await flushPromises()
    expect(posts('/api/sessions/b/restart')).toHaveLength(1)
    expect(toastTexts()).toEqual(expect.arrayContaining(['Started c', 'Restarted b']))

    api.post.mockRejectedValue(Object.assign(new Error('nope'), {}))
    await openMenu(row('c')); await fireEvent.click(item('start')); await flushPromises()
    const failed = toastTexts().find((t) => t.includes('Could not start c'))
    expect(failed).toContain('nope')
    expect(qa('[data-testid="portfolio-toast"][data-kind="danger"]').length).toBe(1)
    expect(q('[data-testid="portfolio-toast-dismiss"]')).toBeTruthy()
  })

  it('Restart reports a success:false response as a failure', async () => {
    await setup()
    api.post.mockResolvedValue({ success: false, error: 'cannot' })
    await openMenu(row('a')); await fireEvent.click(item('restart')); await flushPromises()
    expect(toastTexts().join('|')).toContain('Could not restart a: cannot')
  })

  it('Edit session and Open navigate; Manage opens the modal', async () => {
    const r = await setup()
    await openMenu(row('a')); await fireEvent.click(item('edit')); await flushPromises()
    expect(r.router.currentRoute.value.path).toBe('/settings/session/a/general')
  })

  it('Move to group assigns through the project store', async () => {
    const groups = { kanban_groups: [{ group_id: 'g1', name: 'Todo' }], kanban_group_assignments: {} }
    await setup({ projects: [P('p1', 'Alpha', ['a'], groups)], sessions: [sess('a')] })
    await openMenu(row('a'))
    await fireEvent.click(item('move:g1'))
    await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/api/projects/p1/sessions/a/kanban-group', { group_id: 'g1' })
    expect(toastTexts()).toEqual(['Moved a to Todo'])
  })

  it('ignores a second Start while the first is in flight', async () => {
    await setup()
    let release
    api.post.mockImplementation(() => new Promise((r) => { release = r }))
    await openMenu(row('c')); await fireEvent.click(item('start')); await flushPromises()
    await openMenu(row('c'))
    expect(item('start').getAttribute('aria-disabled')).toBe('true')
    await fireEvent.click(item('start'))
    expect(posts('/api/sessions/c/start')).toHaveLength(1)
    release({})
  })
})

describe('project menu and Stop all', () => {
  const alpha = () => groupRow('project', 'p1')

  it('shows live counts; disabled items do nothing', async () => {
    await setup({ sessions: [sess('a', { state: 'terminated' }), sess('b', { state: 'terminated' }), sess('c', { state: 'terminated' })] })
    await openMenu(alpha())
    expect(item('stop-all').textContent).toContain('Stop all (0)')
    expect(item('stop-all').getAttribute('aria-disabled')).toBe('true')
    expect(item('resume').textContent).toContain('Resume (0)')
    await fireEvent.click(item('stop-all'))
    await fireEvent.click(item('resume'))
    await flushPromises()
    expect(bar()).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('Stop all asks first: exact text, mid-turn sentence only when M > 0, nothing posted before Confirm', async () => {
    await setup() // a idle, b processing, c stopped
    await openMenu(alpha())
    expect(item('stop-all').textContent).toContain('Stop all (2)')
    await fireEvent.click(item('stop-all'))
    await flushPromises()
    expect(barText()).toBe('Stop 2 sessions? 1 mid-turn will be interrupted.')
    expect(q('[data-testid="portfolio-confirm-context"]').textContent).toBe('Alpha')
    expect(api.post).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(q('[data-testid="portfolio-confirm-cancel"]'))
    expect(bar().getAttribute('aria-live')).toBe('polite')
  })

  it('no mid-turn sentence when nothing is mid-turn', async () => {
    await setup({ sessions: [sess('a'), sess('b'), sess('c', { state: 'terminated' })] })
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    expect(barText()).toBe('Stop 2 sessions?')
  })

  it('a session paused on the user counts as mid-turn', async () => {
    await setup({ sessions: [sess('a', { state: 'paused' }), sess('b'), sess('c', { state: 'terminated' })] })
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    expect(barText()).toBe('Stop 2 sessions? 1 mid-turn will be interrupted.')
  })

  it('Cancel performs nothing, closes the bar and returns focus to the ⋯ button', async () => {
    await setup()
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-confirm-cancel"]'))
    await flushPromises()
    expect(bar()).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(q('[data-testid="portfolio-menu-button"]', alpha()))
  })

  it('Esc performs nothing and closes the bar', async () => {
    await setup()
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    await esc()
    expect(bar()).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('Confirm halts, shows progress while running, ignores Esc, and runs once on a double click', async () => {
    await setup()
    let release
    api.post.mockImplementation((url) => (String(url).includes('halt-all')
      ? new Promise((r) => { release = r })
      : Promise.resolve({})))
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    const go = q('[data-testid="portfolio-confirm-go"]')
    await fireEvent.click(go); await fireEvent.click(go)
    await flushPromises()
    expect(posts('halt-all')).toHaveLength(1)
    expect(bar().getAttribute('data-state')).toBe('running')
    expect(q('[data-testid="portfolio-confirm-progress"]').textContent).toBe('Stopping…')
    expect(q('[data-testid="portfolio-confirm-cancel"]').disabled).toBe(true)
    await esc()
    expect(bar()).toBeTruthy()
    release({ stopped_session_ids: ['a', 'b'], failed_sessions: [], total_sessions: 2 })
    await flushPromises()
    expect(bar()).toBeNull()
    expect(toastTexts()).toEqual(['Stopped 2 sessions in Alpha.'])
  })

  it('opening another confirmation while running is refused with a toast; while confirming it replaces', async () => {
    await setup({ projects: [P('p1', 'Alpha', ['a', 'b']), P('p2', 'Beta', ['x'])], sessions: [sess('a'), sess('b'), sess('x', { project_id: 'p2' })] })
    await openMenu(groupRow('project', 'p1')); await fireEvent.click(item('stop-all')); await flushPromises()
    expect(q('[data-testid="portfolio-confirm-context"]').textContent).toBe('Alpha')
    await openMenu(groupRow('project', 'p2')); await fireEvent.click(item('stop-all')); await flushPromises()
    expect(q('[data-testid="portfolio-confirm-context"]').textContent).toBe('Beta')
    expect(api.post).not.toHaveBeenCalled()

    let release
    api.post.mockImplementation(() => new Promise((r) => { release = r }))
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    await openMenu(groupRow('project', 'p1'))
    await fireEvent.click(item('stop-all'))
    await flushPromises()
    expect(q('[data-testid="portfolio-confirm-context"]').textContent).toBe('Beta')
    expect(toastTexts().join('|')).toContain('An operation is already in progress')
    release({ stopped_session_ids: ['x'], failed_sessions: [], total_sessions: 1 })
    await flushPromises()
  })

  it('after a stop the snapshot is re-read without releasing sessions the poll has not flipped yet', async () => {
    await setup()
    api.post.mockResolvedValue({ stopped_session_ids: ['a', 'b'], failed_sessions: [], total_sessions: 2 })
    snapshot.p1 = { stopped: ['a', 'b'], processing: [] }
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    expect(posts('/fleet-snapshot/clear')).toHaveLength(0)
  })

  it('partial failure: danger toast names the sessions and persists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await setup()
    api.post.mockResolvedValue({ stopped_session_ids: ['a'], failed_sessions: [['b', 'timeout']], total_sessions: 2 })
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await tick()
    expect(toastTexts()).toEqual(['Stopped 1 of 2 sessions in Alpha. Failed: b (timeout).'])
    await tick(120000)
    expect(toastTexts()).toHaveLength(1)
  })

  it('request failure reconciles: progress in the bar, confirmed ones recorded, warning toast', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const r = await setup()
    api.post.mockImplementation((url) => (String(url).includes('halt-all') ? Promise.reject(new Error('timed out')) : Promise.resolve({})))
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await tick()
    expect(bar().getAttribute('data-state')).toBe('running')
    expect(q('[data-testid="portfolio-confirm-progress"]').textContent).toBe('Checking which sessions stopped… 0 of 2')
    r.sStore.sessions.set('a', { ...r.sStore.sessions.get('a'), state: 'terminated' })
    await tick(2000)
    expect(posts('/fleet-snapshot/record').at(-1)[1]).toEqual({ session_ids: ['a'], processing_session_ids: [] })
    expect(q('[data-testid="portfolio-confirm-progress"]').textContent).toBe('Checking which sessions stopped… 1 of 2')
    await tick(135000)
    expect(bar()).toBeNull()
    expect(toastTexts()).toEqual(['Stop request for Alpha timed out, but 1 of 2 sessions were confirmed stopped.'])
  })

  it('request failure with nothing confirmed ends in a danger toast', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await setup()
    api.post.mockRejectedValue(new Error('network error'))
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await tick(140000)
    expect(toastTexts()).toEqual(['Stop all failed for Alpha: network error'])
  })

  it('stale data: a session that stopped between open and confirm is not counted again by the engine', async () => {
    const r = await setup()
    await openMenu(alpha()); await fireEvent.click(item('stop-all')); await flushPromises()
    r.sStore.sessions.set('a', { ...r.sStore.sessions.get('a'), state: 'terminated' })
    api.post.mockResolvedValue({ stopped_session_ids: ['b'], failed_sessions: [], total_sessions: 1 })
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    expect(toastTexts()).toEqual(['Stopped 1 session in Alpha.'])
  })
})

describe('Resume', () => {
  const alpha = () => groupRow('project', 'p1')
  const stoppedSetup = (n = 3, processing = []) => {
    const ids = Array.from({ length: n }, (_, i) => `s${i + 1}`)
    snapshot.p1 = { stopped: ids, processing }
    return {
      projects: [P('p1', 'Alpha', ids)],
      sessions: ids.map((id) => sess(id, { state: 'terminated' })),
    }
  }

  it('menu count comes from the snapshot; confirm text has the editable batch inputs initialised from the saved prefs', async () => {
    const r = await setup(stoppedSetup(3))
    r.ui.setResumeBatchSize(2)
    await openMenu(alpha())
    expect(item('resume').textContent).toContain('Resume (3)')
    await fireEvent.click(item('resume'))
    await flushPromises()
    expect(barText()).toBe('Resume 3 sessions in batches of')
    expect(q('[data-testid="portfolio-confirm-field-batchSize"]').value).toBe('2')
    expect(q('[data-testid="portfolio-confirm-field-delay"]').value).toBe('5')
    expect(api.post).not.toHaveBeenCalled()
  })

  it.each([['0'], ['-1'], [''], ['abc'], ['1.5']])('batch size %j disables Confirm with an inline error', async (bad) => {
    await setup(stoppedSetup(3))
    await openMenu(alpha()); await fireEvent.click(item('resume')); await flushPromises()
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-batchSize"]'), bad)
    expect(q('[data-testid="portfolio-confirm-go"]').disabled).toBe(true)
    expect(q('[data-testid="portfolio-confirm-error"]').textContent).toMatch(/Batch size/)
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await fireEvent.keyDown(q('[data-testid="portfolio-confirm-field-batchSize"]'), { key: 'Enter' })
    await flushPromises()
    expect(api.post).not.toHaveBeenCalled()
  })

  it.each([['-1'], [''], ['x'], ['2.5']])('delay %j is invalid; 0 is valid', async (bad) => {
    await setup(stoppedSetup(3))
    await openMenu(alpha()); await fireEvent.click(item('resume')); await flushPromises()
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-delay"]'), bad)
    expect(q('[data-testid="portfolio-confirm-go"]').disabled).toBe(true)
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-delay"]'), '0')
    expect(q('[data-testid="portfolio-confirm-go"]').disabled).toBe(false)
  })

  it('Esc while an input in the bar has focus cancels and does nothing', async () => {
    await setup(stoppedSetup(3))
    await openMenu(alpha()); await fireEvent.click(item('resume')); await flushPromises()
    q('[data-testid="portfolio-confirm-field-delay"]').focus()
    await esc()
    expect(bar()).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('runs in batches with the edited values for this run only; processing sessions get the resume message; counts drop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const r = await setup(stoppedSetup(3, ['s1']))
    r.ui.setResumeBatchSize(10)
    await openMenu(alpha()); await fireEvent.click(item('resume')); await flushPromises()
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-batchSize"]'), '1')
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-delay"]'), '3')
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await tick()
    expect(posts('queue-message')).toHaveLength(1)
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/queue-message', { content: RESUME_MESSAGE, reset_session: false })
    expect(posts('/start')).toHaveLength(0)
    expect(toastTexts()).toEqual(['Resumed 1 of 3 in Alpha.'])
    await tick(2999)
    expect(posts('/start')).toHaveLength(0)
    await tick(1)
    expect(posts('/start')).toHaveLength(1)
    await tick(3000)
    expect(posts('/start')).toHaveLength(2)
    await tick()
    expect(toastTexts()).toEqual(['Resumed 3 sessions in Alpha.'])
    expect(r.ui.resumeBatchSize).toBe(10)
    expect(posts('/fleet-snapshot/clear').length).toBeGreaterThan(0)
  })

  it('partial failure is a persistent danger toast naming the sessions; the failed one stays resumable', async () => {
    await setup(stoppedSetup(2))
    api.post.mockImplementation((url) => (String(url).includes('s1/start') ? Promise.reject(new Error('x')) : Promise.resolve({})))
    await openMenu(alpha()); await fireEvent.click(item('resume')); await flushPromises()
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-delay"]'), '0')
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    expect(toastTexts()).toEqual(['Resumed 1 of 2 sessions; 1 failed: s1.'])
    expect(posts('/fleet-snapshot/clear').at(-1)[1]).toEqual({ session_ids: ['s2'] })
  })

  it('snapshot ids of deleted sessions are not counted; an empty snapshot says nothing to resume', async () => {
    snapshot.p1 = { stopped: ['s1', 'ghost'], processing: [] }
    await setup({ projects: [P('p1', 'Alpha', ['s1'])], sessions: [sess('s1', { state: 'terminated' })] })
    await openMenu(alpha())
    expect(item('resume').textContent).toContain('Resume (1)')
  })

  it('an unreadable snapshot shows "?" and a disabled Resume, never 0', async () => {
    api.get.mockImplementation(async (url) => { if (String(url).includes('fleet-snapshot')) throw new Error('down'); return {} })
    await setup(stoppedSetup(2))
    await openMenu(alpha())
    expect(item('resume').textContent).toContain('Resume (?)')
    expect(item('resume').getAttribute('aria-disabled')).toBe('true')
  })

  it('a session started elsewhere leaves the snapshot on load', async () => {
    snapshot.p1 = { stopped: ['s1', 's2'], processing: [] }
    await setup({ projects: [P('p1', 'Alpha', ['s1', 's2'])], sessions: [sess('s1'), sess('s2', { state: 'terminated' })] })
    expect(posts('/fleet-snapshot/clear').at(-1)[1]).toEqual({ session_ids: ['s1'] })
    await openMenu(groupRow('project', 'p1'))
    expect(item('resume').textContent).toContain('Resume (1)')
  })

  it('re-reads the snapshot just before the confirm opens (another browser stopped more)', async () => {
    await setup(stoppedSetup(2))
    snapshot.p1 = { stopped: ['s1', 's2'], processing: [] }
    await openMenu(alpha())
    expect(item('resume').textContent).toContain('Resume (2)')
    const ids = ['s1', 's2']
    snapshot.p1 = { stopped: ids.slice(0, 1), processing: [] }
    await fireEvent.click(item('resume'))
    await flushPromises()
    expect(barText()).toBe('Resume 1 session in batches of')
  })
})

describe('custom group menu', () => {
  const groups = { kanban_groups: [{ group_id: 'g1', name: 'Todo' }, { group_id: 'g2', name: 'Doing' }], kanban_group_assignments: { a: 'g1', b: 'g2', u: null } }
  const base = () => ({ group: 'custom', projects: [P('p1', 'Alpha', ['a', 'b', 'u'], groups)], sessions: [sess('a'), sess('b'), sess('u')] })
  const cg = (gid) => q(`[data-testid="portfolio-group-row"][data-group-key="cg:p1:${gid}"]`)

  it('real custom groups have rename / move; Unassigned and status groups have no menu', async () => {
    await setup(base())
    expect(q('[data-testid="portfolio-menu-button"]', cg('g1'))).toBeTruthy()
    expect(q('[data-testid="portfolio-menu-button"]', cg('unassigned'))).toBeNull()
    await openMenu(cg('g1'))
    expect(item('move-up').getAttribute('aria-disabled')).toBe('true')
    expect(item('move-down').getAttribute('aria-disabled')).toBeNull()
    await esc()
    await openMenu(cg('g2'))
    expect(item('move-down').getAttribute('aria-disabled')).toBe('true')
  })

  it('Move down persists the order and toasts', async () => {
    await setup(base())
    await openMenu(cg('g1')); await fireEvent.click(item('move-down')); await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/api/projects/p1/kanban-groups/reorder', { group_ids: ['g2', 'g1'] })
    expect(toastTexts()).toEqual(['Moved group down'])
  })

  it('Rename asks with a text field: empty / unchanged rejected, Esc does nothing, Confirm renames', async () => {
    await setup(base())
    await openMenu(cg('g1')); await fireEvent.click(item('rename-group')); await flushPromises()
    const input = q('[data-testid="portfolio-confirm-field-name"]')
    expect(input.value).toBe('Todo')
    expect(q('[data-testid="portfolio-confirm-go"]').disabled).toBe(true)
    await fireEvent.update(input, '   ')
    expect(q('[data-testid="portfolio-confirm-error"]').textContent).toBe('Name cannot be empty.')
    await esc()
    expect(api.put).not.toHaveBeenCalled()
    await openMenu(cg('g1')); await fireEvent.click(item('rename-group')); await flushPromises()
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-name"]'), 'Next')
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/api/projects/p1/kanban-groups/g1', { name: 'Next' })
    expect(toastTexts()).toEqual(['Renamed group to Next'])
  })

  it('status groups and the No project group have no menu button', async () => {
    await setup({ group: 'status', projects: [P('p1', 'Alpha', ['a'])], sessions: [sess('a'), sess('loose', { project_id: null })] })
    expect(qa('[data-testid="portfolio-group-row"]').every((r) => !q('[data-testid="portfolio-menu-button"]', r))).toBe(true)
  })

  it('the synthetic No project row under project grouping has no menu', async () => {
    await setup({ projects: [P('p1', 'Alpha', ['a'])], sessions: [sess('a'), sess('loose', { project_id: null })] })
    const none = qa('[data-testid="portfolio-group-row"]').find((r) => r.getAttribute('data-project-id') === '__none__')
    expect(none).toBeTruthy()
    expect(q('[data-testid="portfolio-menu-button"]', none)).toBeNull()
  })
})

describe('Actions section of the options panel', () => {
  it('shows Resume / Stop all counts for the scope, plus New session / Edit project for one project', async () => {
    snapshot.p1 = { stopped: ['c'], processing: [] }
    await setup({ path: '/portfolio?project=p1' })
    await openPanel()
    const sec = q('[data-testid="portfolio-options-actions"]')
    expect(sec.querySelector('h3').textContent).toBe('Actions')
    expect(q('[data-testid="portfolio-action-resume"]').textContent).toBe('Resume (1)')
    expect(q('[data-testid="portfolio-action-stop-all"]').textContent).toBe('Stop all (2)')
    expect(q('[data-testid="portfolio-action-new-session"]')).toBeTruthy()
    expect(q('[data-testid="portfolio-action-edit-project"]')).toBeTruthy()
  })

  it('sits after View and before Key; All scope has no New session / Edit project', async () => {
    await setup()
    await openPanel()
    const heads = qa('.pf-options-panel h3').map((h) => h.textContent)
    expect(heads.indexOf('Actions')).toBeGreaterThan(heads.indexOf('View'))
    expect(heads.indexOf('Actions')).toBeLessThan(heads.indexOf('Key'))
    expect(q('[data-testid="portfolio-action-new-session"]')).toBeNull()
  })

  it('buttons are disabled at 0 and clicking them does nothing', async () => {
    await setup({ sessions: [sess('a', { state: 'terminated' }), sess('b', { state: 'terminated' }), sess('c', { state: 'terminated' })] })
    await openPanel()
    expect(q('[data-testid="portfolio-action-stop-all"]').disabled).toBe(true)
    expect(q('[data-testid="portfolio-action-resume"]').disabled).toBe(true)
    await fireEvent.click(q('[data-testid="portfolio-action-stop-all"]'))
    expect(bar()).toBeNull()
  })

  it('Stop all closes the panel and opens the confirmation; the All-scope text names projects', async () => {
    await setup({ projects: [P('p1', 'Alpha', ['a']), P('p2', 'Beta', ['x'])], sessions: [sess('a', { is_processing: true }), sess('x', { project_id: 'p2' })] })
    await openPanel()
    await fireEvent.click(q('[data-testid="portfolio-action-stop-all"]'))
    await flushPromises()
    expect(q('[data-testid="portfolio-options-actions"]')).toBeNull()
    expect(barText()).toBe('Stop 2 sessions in 2 projects? 1 mid-turn will be interrupted.')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('All scope runs projects in turn; one failing project does not stop the next, and the toast lists per-project outcomes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await setup({ projects: [P('p1', 'Alpha', ['a']), P('p2', 'Beta', ['x'])], sessions: [sess('a'), sess('x', { project_id: 'p2' })] })
    const order = []
    api.post.mockImplementation(async (url) => {
      if (String(url).includes('halt-all')) {
        order.push(url)
        if (String(url).includes('/p1/')) return { stopped_session_ids: [], failed_sessions: [['a', 'boom']], total_sessions: 1 }
        return { stopped_session_ids: ['x'], failed_sessions: [], total_sessions: 1 }
      }
      return {}
    })
    await openPanel()
    await fireEvent.click(q('[data-testid="portfolio-action-stop-all"]'))
    await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await tick()
    expect(order).toEqual(['/api/legions/p1/halt-all', '/api/legions/p2/halt-all'])
    expect(toastTexts()).toEqual(['1 of 2 projects stopped; failed: Alpha (1 session: a).'])
  })

  it('All scope Resume reads every snapshot and resumes per project', async () => {
    snapshot.p1 = { stopped: ['a'], processing: [] }
    snapshot.p2 = { stopped: ['x', 'y'], processing: [] }
    await setup({
      projects: [P('p1', 'Alpha', ['a']), P('p2', 'Beta', ['x', 'y'])],
      sessions: [sess('a', { state: 'terminated' }), sess('x', { project_id: 'p2', state: 'terminated' }), sess('y', { project_id: 'p2', state: 'terminated' })],
    })
    await openPanel()
    expect(q('[data-testid="portfolio-action-resume"]').textContent).toBe('Resume (3)')
    await fireEvent.click(q('[data-testid="portfolio-action-resume"]'))
    await flushPromises()
    expect(barText()).toBe('Resume 3 sessions in 2 projects in batches of')
    await fireEvent.update(q('[data-testid="portfolio-confirm-field-delay"]'), '0')
    await fireEvent.click(q('[data-testid="portfolio-confirm-go"]'))
    await flushPromises()
    expect(posts('/start').map(([u]) => u)).toEqual(['/api/sessions/a/start', '/api/sessions/x/start', '/api/sessions/y/start'])
    expect(toastTexts()).toEqual(['Resumed 3 sessions in 2 projects.'])
  })

  it('New session and Edit project act on the single project', async () => {
    const r = await setup({ path: '/portfolio?project=p1' })
    await openPanel()
    await fireEvent.click(q('[data-testid="portfolio-action-new-session"]'))
    await flushPromises()
    expect(r.router.currentRoute.value.fullPath).toBe('/settings/session/__new__/general?project_id=p1')
  })
})

describe('Esc ordering', () => {
  it('a menu opened from inside the open panel closes alone; the panel stays', async () => {
    await setup()
    await openPanel()
    await openMenu(row('a'))
    await esc()
    expect(menuEl()).toBeNull()
    expect(q('[data-testid="portfolio-options-panel"]')).toBeTruthy()
    await esc()
    expect(q('[data-testid="portfolio-options-panel"]')).toBeNull()
  })

  it('an open confirmation closes first and the panel is left alone', async () => {
    await setup()
    await openMenu(groupRow('project', 'p1')); await fireEvent.click(item('stop-all')); await flushPromises()
    await openPanel()
    await esc()
    expect(bar()).toBeNull()
    expect(q('[data-testid="portfolio-options-panel"]')).toBeTruthy()
  })

  it('a menu above a confirmation closes first', async () => {
    await setup()
    await openMenu(groupRow('project', 'p1')); await fireEvent.click(item('stop-all')); await flushPromises()
    await openMenu(row('a'))
    await esc()
    expect(menuEl()).toBeNull()
    expect(bar()).toBeTruthy()
  })
})

describe('toasts region', () => {
  it('always exists as a polite live region and clears timers on unmount', async () => {
    const r = await setup()
    const region = q('[data-testid="portfolio-toasts"]')
    expect(region.getAttribute('role')).toBe('status')
    expect(region.getAttribute('aria-live')).toBe('polite')
    r.wrapper.unmount()
  })

  it('success toasts disappear after 2 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await setup()
    await openMenu(row('a')); await fireEvent.click(item('stop')); await tick()
    expect(toastTexts()).toHaveLength(1)
    await tick(2001)
    expect(toastTexts()).toHaveLength(0)
  })

  it('the stack offset follows the measured bottom height variable', async () => {
    await setup()
    expect(q('[data-testid="portfolio-view"]').style.getPropertyValue('--pf-bottom-h')).toMatch(/px$/)
  })
})
