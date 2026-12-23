import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { apiGet } from '@/utils/api'
import { STATUS_FILTERS } from '@/utils/portfolioFilter'
import trackDefs from '../PortfolioTrackDefs.vue?raw'
import keySrc from '../PortfolioOptionsKey.vue?raw'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2439 (Portfolio P6): status counts, filters, search and the options panel through the real page.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
]
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({
  session_id: id, name: id, state: 'active', is_processing: false, last_activity_at: iso(Date.now() - 3600000), ...extra,
})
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

async function setup(sessions) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([
    ['p1', P('p1', 'Alpha', ['alice', 'bob', 'carol'])], ['p2', P('p2', 'Beta', ['dave'])],
  ])
  const list = sessions ?? [
    sess('alice', { role: 'builder' }),
    sess('bob', { state: 'paused', parent_overseer_id: 'alice' }),
    sess('carol', { state: 'paused', parent_overseer_id: 'bob' }),
    sess('dave', { state: 'error' }),
    sess('erin', { state: 'terminated' }),
    sess('fred', { last_activity_at: iso(Date.now() - 9 * 86400000) }),
  ]
  useSessionStore(r.pinia).sessions = new Map(list.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}
const rowIds = (r) => [...r.container.querySelectorAll('[data-pf-row]')].map((el) => el.getAttribute('data-session-id') || `g:${el.getAttribute('data-project-id')}`)
const count = (r, k) => r.getByTestId(`portfolio-count-${k}`)
const openPanel = async (r) => { await fireEvent.click(r.getByTestId('portfolio-options-button')); await flushPromises() }
const search = async (r, v) => { await fireEvent.update(r.getByTestId('portfolio-search-input'), v); await flushPromises() }

describe('status counts', () => {
  it('count the scope, with accessible names and one pressed state at a time', async () => {
    const r = await setup()
    expect(count(r, 'paused').getAttribute('aria-label')).toBe('Paused on you, 2')
    expect(count(r, 'error').getAttribute('aria-label')).toBe('Error, 1')
    expect(count(r, 'stopped').getAttribute('aria-label')).toBe('Stopped, 1')
    expect(count(r, 'quiet').getAttribute('aria-label')).toBe('Quiet over 5 days, 1')
    expect(count(r, 'processing').getAttribute('aria-label')).toBe('Processing, 0')
    expect(count(r, 'idle').getAttribute('aria-label')).toBe('Idle, 2')
    expect(r.getByRole('group', { name: 'Filter by status' })).toBeTruthy()
    await fireEvent.click(count(r, 'paused'))
    await fireEvent.click(count(r, 'error'))
    expect(count(r, 'paused').getAttribute('aria-pressed')).toBe('false')
    expect(count(r, 'error').getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(count(r, 'error'))
    expect(count(r, 'error').getAttribute('aria-pressed')).toBe('false')
  })

  it('filter the rows flat; counts ignore the filter; clearing restores the hierarchy and collapse', async () => {
    const r = await setup()
    const before = rowIds(r)
    expect(before).toContain('g:p1')
    await fireEvent.click(count(r, 'paused'))
    await flushPromises()
    const flat = rowIds(r)
    expect(flat).toEqual(['g:p1', 'bob', 'carol'].filter((x) => flat.includes(x)))
    expect(flat).toContain('bob')
    expect(flat).not.toContain('dave')
    expect(r.container.querySelector('[data-session-id="carol"]').getAttribute('aria-level')).toBe('2')
    expect(count(r, 'error').getAttribute('aria-label')).toBe('Error, 1')
    expect(r.getByTestId('portfolio-scope-summary').textContent).toContain('flat while filtering')
    await fireEvent.click(r.getByTestId('portfolio-summary-clear'))
    await flushPromises()
    expect(rowIds(r)).toEqual(before)
  })

  it('Idle filters to display-status idle (including the quiet one), combines with search, bar and panel agree (#2508)', async () => {
    const r = await setup()
    await fireEvent.click(count(r, 'idle'))
    await flushPromises()
    expect(rowIds(r).filter((x) => !x.startsWith('g:'))).toEqual(['alice', 'fred'])
    expect(count(r, 'idle').getAttribute('aria-pressed')).toBe('true')
    expect(count(r, 'quiet').getAttribute('aria-label')).toBe('Quiet over 5 days, 1')
    await openPanel(r)
    const item = r.getByTestId('portfolio-status-idle')
    expect(item.getAttribute('aria-pressed')).toBe('true')
    expect(item.textContent).toContain('Idle')
    expect(item.textContent.trim().endsWith('2')).toBe(true)
    await search(r, 'fre')
    expect(rowIds(r).filter((x) => !x.startsWith('g:'))).toEqual(['fred'])
    await search(r, '')
    await fireEvent.click(r.getByTestId('portfolio-status-quiet'))
    await flushPromises()
    expect(rowIds(r).filter((x) => !x.startsWith('g:'))).toEqual(['fred'])
    await fireEvent.click(r.getByTestId('portfolio-status-idle'))
    await flushPromises()
    expect(count(r, 'idle').getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(r.getByTestId('portfolio-status-idle'))
    await flushPromises()
    expect(count(r, 'idle').getAttribute('aria-pressed')).toBe('false')
  })

  it('a zero count is dimmed but still filters and shows the empty state with Clear', async () => {
    const r = await setup()
    expect(count(r, 'processing').className).toContain('pf-count-zero')
    await fireEvent.click(count(r, 'processing'))
    await flushPromises()
    expect(r.getByTestId('portfolio-empty').textContent).toContain('No sessions match')
    expect(r.getByTestId('portfolio-control-bar')).toBeTruthy()
    await fireEvent.click(r.getByTestId('portfolio-empty-clear'))
    await flushPromises()
    expect(r.queryByTestId('portfolio-empty')).toBeNull()
    expect(rowIds(r).length).toBeGreaterThan(3)
  })

  it('a processing session finishing updates the counts and leaves a Processing-filtered list', async () => {
    const r = await setup([sess('alice', { is_processing: true }), sess('bob')])
    await fireEvent.click(count(r, 'processing'))
    await flushPromises()
    expect(rowIds(r)).toContain('alice')
    const store = useSessionStore(r.pinia)
    store.sessions = new Map([...store.sessions, ['alice', { ...store.sessions.get('alice'), is_processing: false }]])
    await flushPromises()
    expect(rowIds(r)).not.toContain('alice')
    expect(count(r, 'processing').getAttribute('aria-label')).toBe('Processing, 0')
  })
})

describe('search', () => {
  it('matches name, role and project name, live, and Clear restores', async () => {
    const r = await setup()
    await openPanel(r)
    await search(r, '  BUILD ')
    expect(rowIds(r)).toContain('alice')
    expect(rowIds(r)).not.toContain('dave')
    await search(r, 'beta')
    expect(rowIds(r)).toEqual(['g:p2', 'dave'])
    await search(r, 'zzz')
    expect(r.getByTestId('portfolio-empty')).toBeTruthy()
    await fireEvent.click(r.getByTestId('portfolio-search-clear'))
    await flushPromises()
    expect(r.queryByTestId('portfolio-empty')).toBeNull()
    expect(r.getByTestId('portfolio-search-input').value).toBe('')
  })

  it('filters survive a scope change and are gone after the page is left', async () => {
    const r = await setup()
    await openPanel(r)
    await search(r, 'dave')
    await r.router.push('/portfolio?project=p2')
    await flushPromises()
    expect(r.getByTestId('portfolio-search-input').value).toBe('dave')
    expect(rowIds(r)).toEqual(['g:p2', 'dave'])
    await r.router.push('/')
    await flushPromises()
    await r.router.push('/portfolio')
    await flushPromises()
    await openPanel(r)
    expect(r.getByTestId('portfolio-search-input').value).toBe('')
  })
})

describe('options panel', () => {
  it('opens and closes by the button, Esc (focus back to the button) and an outside pointerdown', async () => {
    const r = await setup()
    const btn = r.getByTestId('portfolio-options-button')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    await openPanel(r)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(btn.getAttribute('aria-controls')).toBe(r.getByRole('group', { name: 'Options' }).id)
    r.getByTestId('portfolio-search-input').focus()
    await fireEvent.keyDown(r.getByTestId('portfolio-search-input'), { key: 'Escape' })
    await flushPromises()
    expect(r.queryByTestId('portfolio-options-panel')).toBeNull()
    expect(document.activeElement).toBe(btn)
    await openPanel(r)
    await fireEvent.pointerDown(r.getByTestId('portfolio-rows'))
    await flushPromises()
    expect(r.queryByTestId('portfolio-options-panel')).toBeNull()
    await openPanel(r)
    await fireEvent.click(btn)
    expect(r.queryByTestId('portfolio-options-panel')).toBeNull()
  })

  it('outside click does not steal focus, Tab does not close, Status keeps it open', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.keyDown(r.getByTestId('portfolio-search-input'), { key: 'Tab' })
    expect(r.getByTestId('portfolio-options-panel')).toBeTruthy()
    await fireEvent.click(r.getByTestId('portfolio-status-error'))
    await flushPromises()
    expect(r.getByTestId('portfolio-options-panel')).toBeTruthy()
    expect(count(r, 'error').getAttribute('aria-pressed')).toBe('true')
    expect(r.getByTestId('portfolio-status-error').getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(r.getByTestId('portfolio-status-all'))
    expect(count(r, 'error').getAttribute('aria-pressed')).toBe('false')
    const other = r.getByTestId('portfolio-range-1d')
    other.focus()
    await fireEvent.pointerDown(other)
    expect(document.activeElement).toBe(other)
  })

  it('does not intercept Esc while closed and defers to a handler that already handled it', async () => {
    const r = await setup()
    const probe = vi.fn()
    document.addEventListener('keydown', probe)
    await fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(probe).toHaveBeenCalledTimes(1)
    await openPanel(r)
    const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    handled.preventDefault()
    document.body.dispatchEvent(handled)
    expect(r.getByTestId('portfolio-options-panel')).toBeTruthy()
    document.removeEventListener('keydown', probe)
  })

  it('an open project list handles its own Esc first and leaves the panel open', async () => {
    const r = await setup()
    await openPanel(r)
    await fireEvent.click(r.getByTestId('portfolio-project-select'))
    await flushPromises()
    await fireEvent.keyDown(r.getByTestId('portfolio-project-list'), { key: 'Escape' })
    await flushPromises()
    expect(r.queryByTestId('portfolio-project-list')).toBeNull()
    expect(r.getByTestId('portfolio-options-panel')).toBeTruthy()
  })

  it('Key explains quiet vs idle in words and its swatches reference real pattern ids', async () => {
    const r = await setup()
    await openPanel(r)
    const text = r.getByTestId('portfolio-key-quiet').textContent.replace(/\s+/g, ' ')
    expect(text).toContain('Quiet over 5 days shares the idle ring')
    expect(text).toContain('idle with no activity for 5 days or more')
    expect(text).toContain('active within the last 5 days')
    for (const id of [...keySrc.matchAll(/url\(#([\w-]+)\)/g)].map((m) => m[1])) expect(trackDefs).toContain(`id="${id}"`)
    expect(STATUS_FILTERS).toHaveLength(7)
  })
})

// Issue #2507: custom-group filter in the options panel (groups per project; AND with search and status).
describe('custom-group filter', () => {
  const grouped = async (withGroups = true) => {
    const r = await setup()
    if (withGroups) {
      const store = useProjectStore(r.pinia)
      store.projects = new Map([
        ['p1', { ...P('p1', 'Alpha', ['alice', 'bob', 'carol']), kanban_groups: [{ group_id: 'g1', name: 'Doing' }], kanban_group_assignments: { alice: 'g1', carol: 'gone' } }],
        ['p2', { ...P('p2', 'Beta', ['dave']), kanban_groups: [{ group_id: 'h1', name: 'Doing' }], kanban_group_assignments: { dave: 'h1' } }],
      ])
      await flushPromises()
    }
    await openPanel(r)
    return r
  }
  const key = (r, k) => r.getByTestId(`portfolio-group-${k}`)
  const sessionIds = (r) => [...r.container.querySelectorAll('[data-pf-row][data-session-id]')].map((el) => el.getAttribute('data-session-id')).sort()

  it('is hidden when no project in scope has groups', async () => {
    const r = await grouped(false)
    expect(r.queryByTestId('portfolio-options-groups')).toBeNull()
  })

  it('lists per-project groups plus Unassigned as pressed toggles; several selected filter the list', async () => {
    const r = await grouped()
    expect(r.getByTestId('portfolio-options-groups')).toBeTruthy()
    expect(key(r, 'cg:p1:g1').textContent).toContain('Alpha › Doing')
    expect(key(r, 'cg:p2:h1').textContent).toContain('Beta › Doing')
    expect(key(r, 'cg:p1:unassigned').getAttribute('aria-pressed')).toBe('false')
    await fireEvent.click(key(r, 'cg:p1:g1'))
    expect(key(r, 'cg:p1:g1').getAttribute('aria-pressed')).toBe('true')
    expect(sessionIds(r)).toEqual(['alice'])
    await fireEvent.click(key(r, 'cg:p2:h1'))
    expect(sessionIds(r)).toEqual(['alice', 'dave'])
    await fireEvent.click(key(r, 'cg:p1:unassigned'))
    expect(sessionIds(r)).toEqual(['alice', 'bob', 'carol', 'dave'])
    expect(r.getByTestId('portfolio-options-panel')).toBeTruthy()
    expect(r.getByTestId('portfolio-search-matches').textContent).toBe('4 sessions match')
    // the badge on the ☰ button counts the selected groups (visible with the panel closed, also on phones)
    expect(r.getByTestId('portfolio-options-badge').textContent).toBe('3')
    expect(r.getByTestId('portfolio-options-button').getAttribute('aria-label')).toBe('Options, 3 custom groups selected')
    await fireEvent.click(r.getByTestId('portfolio-groups-clear'))
    expect(r.queryByTestId('portfolio-options-badge')).toBeNull()
    expect(r.getByTestId('portfolio-options-button').getAttribute('aria-label')).toBe('Options')
  })

  it('combines with search and status; the summary names the groups; Clear all and the summary Clear reset it', async () => {
    const r = await grouped()
    await fireEvent.click(key(r, 'cg:p1:unassigned'))
    expect(sessionIds(r)).toEqual(['bob', 'carol'])
    await fireEvent.click(r.getByTestId('portfolio-status-paused'))
    await search(r, 'car')
    expect(sessionIds(r)).toEqual(['carol'])
    expect(r.getByTestId('portfolio-scope-summary').textContent).toContain('Group: Alpha › Unassigned')
    expect(r.getByTestId('portfolio-scope-summary').textContent).toContain('flat while filtering')
    await fireEvent.click(r.getByTestId('portfolio-clear-all'))
    await flushPromises()
    expect(key(r, 'cg:p1:unassigned').getAttribute('aria-pressed')).toBe('false')
    expect(r.getByTestId('portfolio-groups-clear').disabled).toBe(true)
    expect(rowIds(r)).toContain('g:p1')
  })

  it('shows the empty state with Clear when the groups match nothing; Clear groups only resets the groups', async () => {
    const r = await grouped()
    await fireEvent.click(key(r, 'cg:p2:h1'))
    await fireEvent.click(r.getByTestId('portfolio-status-paused'))
    expect(r.getByTestId('portfolio-empty').textContent).toContain('No sessions match')
    expect(r.getByTestId('portfolio-search-matches').textContent).toBe('No sessions match')
    await fireEvent.click(r.getByTestId('portfolio-groups-clear'))
    expect(count(r, 'paused').getAttribute('aria-pressed')).toBe('true')
    expect(r.queryByTestId('portfolio-empty')).toBeNull()
    await fireEvent.click(key(r, 'cg:p2:h1'))
    await fireEvent.click(r.getByTestId('portfolio-empty-clear'))
    expect(key(r, 'cg:p2:h1').getAttribute('aria-pressed')).toBe('false')
  })

  it('a project scope offers only its own groups, unqualified, and ignores a selection the scope no longer offers', async () => {
    const r = await grouped()
    await fireEvent.click(key(r, 'cg:p2:h1'))
    await r.router.push('/portfolio?project=p1')
    await flushPromises()
    expect(r.queryByTestId('portfolio-group-cg:p2:h1')).toBeNull()
    expect(key(r, 'cg:p1:g1').textContent.trim()).toBe('Doing')
    expect(sessionIds(r)).toEqual(['alice', 'bob', 'carol']) // stale key ignored, not zeroing the list
    expect(r.getByTestId('portfolio-groups-clear').disabled).toBe(true)
  })
})
