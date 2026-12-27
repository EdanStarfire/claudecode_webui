import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2552 (G3): manage and assign global groups from the Portfolio (row menu, session menu, selection bar,
// Options manager), through the real page.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const H = 3600000
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - H).toISOString(), ...extra })
const P = (id, name, session_ids = []) => ({ project_id: id, name, session_ids, order: id === 'p1' ? 0 : id === 'p2' ? 1 : 2 })
const GG = [{ group_id: 'g1', name: 'Billing' }, { group_id: 'g2', name: 'Onboarding' }]

let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ groups: GG })
  api.post.mockResolvedValue({})
  api.put.mockResolvedValue({})
  api.delete.mockResolvedValue({ success: true, cleared: 0 })
})
afterEach(() => {
  document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove())
  errorSpy.mockRestore()
})

const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const tid = (id, root = document) => q(`[data-testid="${id}"]`, root)
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const ggRow = (id) => q(`[data-group-key="gg:${id}"]`)
const item = (key) => tid(`portfolio-menu-item-${key}`)
const toastTexts = () => qa('[data-testid="portfolio-toast"] .pf-toast-text').map((t) => t.textContent.replace(/\s+/g, ' ').trim())
const click = async (el) => { await fireEvent.click(el); await flushPromises() }
const pick = async (el, key) => { await click(tid('portfolio-menu-button', el)); await click(item(key)) }
const typeName = async (v) => { await fireEvent.update(tid('portfolio-confirm-field-name'), v); await flushPromises() }
const sessions = () => [
  sess('a'), sess('b', { project_id: 'p2' }), sess('c', { project_id: 'p3' }), sess('z', { project_id: undefined }),
  sess('d', { global_group_id: 'g1' }), sess('e', { project_id: 'p2', global_group_id: 'g1' }),
]

async function setup({ group = 'global', loadedGroups = GG } = {}) {
  localStorage.setItem('webui-portfolio-group', group)
  __resetPortfolioViewOptions()
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([P('p1', 'Alpha', ['a', 'd']), P('p2', 'Beta', ['b', 'e']), P('p3', 'Gamma', ['c'])].map((p) => [p.project_id, p]))
  const sStore = useSessionStore(r.pinia)
  sStore.sessions = new Map(sessions().map((s) => [s.session_id, s]))
  const gStore = useGlobalGroupsStore(r.pinia)
  gStore.setGroups(loadedGroups)
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, sStore, gStore }
}
const selectAll = async (ids) => {
  await pick(row(ids[0]), 'select')
  for (const id of ids.slice(1)) await click(row(id))
}

describe('group row menu (#2552 AC1)', () => {
  it('Rename, Move up/down and Delete on a global group; none on "No global group"', async () => {
    await setup()
    await click(tid('portfolio-menu-button', ggRow('g1')))
    expect(qa('[role="menuitem"]', q('.pf-menu')).map((e) => e.getAttribute('data-key'))).toEqual(['select-all', 'rename-group', 'move-up', 'move-down', 'delete-group'])
    expect(item('move-up').disabled || item('move-up').getAttribute('aria-disabled')).toBeTruthy()
    await fireEvent.keyDown(document.activeElement, { key: 'Escape' }); await flushPromises()
    expect(tid('portfolio-menu-button', ggRow('none'))).toBeNull()
  })

  it('Move down reorders with one request; Rename validates, sends and updates the list', async () => {
    const r = await setup()
    api.put.mockResolvedValueOnce({ success: true, groups: [GG[1], GG[0]] })
    await pick(ggRow('g1'), 'move-down')
    expect(api.put).toHaveBeenCalledWith('/api/global-groups/reorder', { group_ids: ['g2', 'g1'] })
    expect(r.gStore.groups.map((g) => g.group_id)).toEqual(['g2', 'g1'])

    await pick(ggRow('g2'), 'rename-group')
    await typeName('  billing '); expect(tid('portfolio-confirm-error').textContent).toMatch(/already exists/)
    await typeName('Onboarding'); expect(tid('portfolio-confirm-error').textContent).toMatch(/different name/)
    await typeName('  Launch '); expect(tid('portfolio-confirm-go').disabled).toBe(false)
    api.put.mockResolvedValueOnce({ success: true, group: { group_id: 'g2', name: 'Launch' } })
    await click(tid('portfolio-confirm-go'))
    expect(api.put).toHaveBeenLastCalledWith('/api/global-groups/g2', { name: 'Launch' })
    expect(r.gStore.byId.get('g2').name).toBe('Launch')
  })

  it('Delete shows the count text, clears the members locally and keeps the sessions', async () => {
    const r = await setup()
    await pick(ggRow('g1'), 'delete-group')
    expect(tid('portfolio-confirm-text').textContent).toBe("Delete 'Billing'? 2 sessions in 2 projects will have no global group. The sessions are not deleted.")
    api.delete.mockResolvedValueOnce({ success: true, cleared: 2 })
    await click(tid('portfolio-confirm-go'))
    expect(api.delete).toHaveBeenCalledWith('/api/global-groups/g1')
    expect(r.gStore.byId.has('g1')).toBe(false)
    expect(r.sStore.sessions.get('d').global_group_id).toBeNull()
    expect(r.sStore.sessions.has('d')).toBe(true)
  })

  it('a failed write toasts the error and refetches the list (AC6)', async () => {
    await setup()
    await pick(ggRow('g1'), 'delete-group')
    api.delete.mockRejectedValueOnce(Object.assign(new Error('gone'), { data: { detail: 'Global group not found' } }))
    api.get.mockClear()
    await click(tid('portfolio-confirm-go'))
    expect(toastTexts().join('|')).toMatch(/Could not delete global group Billing: Global group not found/)
    expect(api.get).toHaveBeenCalledWith('/api/global-groups')
  })
})

describe('create (#2552 AC2)', () => {
  it('"+ New global group…" is at the end of the rows in the global grouping only', async () => {
    await setup()
    expect(tid('portfolio-new-global-group')).toBeTruthy()
    document.body.innerHTML = ''
    await setup({ group: 'project' })
    expect(tid('portfolio-new-global-group')).toBeNull()
  })

  it('creates a group; a duplicate (any case, trimmed) is an inline error; a server 409 toasts and refetches', async () => {
    const r = await setup()
    await click(tid('portfolio-new-global-group'))
    await typeName('   '); expect(tid('portfolio-confirm-error').textContent).toMatch(/empty/)
    await typeName(' BILLING '); expect(tid('portfolio-confirm-error').textContent).toMatch(/already exists/)
    expect(tid('portfolio-confirm-go').disabled).toBe(true)
    await typeName(' Research ')
    api.post.mockResolvedValueOnce({ success: true, group: { group_id: 'g3', name: 'Research' }, groups: [...GG, { group_id: 'g3', name: 'Research' }] })
    await click(tid('portfolio-confirm-go'))
    expect(api.post).toHaveBeenCalledWith('/api/global-groups', { name: 'Research' })
    expect(r.gStore.groups.map((g) => g.name)).toEqual(['Billing', 'Onboarding', 'Research'])
    expect(toastTexts()).toContain('Created global group Research')

    await click(tid('portfolio-new-global-group'))
    await typeName('Raced')
    api.post.mockRejectedValueOnce(Object.assign(new Error('dup'), { data: { detail: 'duplicate name' } }))
    api.get.mockClear()
    await click(tid('portfolio-confirm-go'))
    expect(toastTexts().join('|')).toMatch(/Could not create global group Raced: duplicate name/)
    expect(api.get).toHaveBeenCalledWith('/api/global-groups')
  })
})

describe('session row menu (#2552 AC3)', () => {
  it('offers the Global group block for a project-less session; a move sends one request and patches the session', async () => {
    const r = await setup()
    await click(tid('portfolio-menu-button', row('z')))
    expect(qa('[role="menuitem"]', q('.pf-menu')).map((e) => e.getAttribute('data-key')).filter((k) => /^g(move|new)/.test(k))).toEqual(['gmove:g1', 'gmove:g2', 'gnew'])
    api.put.mockResolvedValueOnce({ updated: ['z'], unchanged: [], missing: [], rejected: [] })
    await click(item('gmove:g1'))
    expect(api.put).toHaveBeenCalledWith('/api/global-groups/members', { session_ids: ['z'], group_id: 'g1' })
    expect(r.sStore.sessions.get('z').global_group_id).toBe('g1')
    expect(toastTexts()).toContain('Moved z to Billing')
  })

  it('"New global group…" creates then assigns the session', async () => {
    await setup()
    await pick(row('a'), 'gnew')
    await typeName('Fresh')
    api.post.mockResolvedValueOnce({ success: true, group: { group_id: 'g9', name: 'Fresh' }, groups: [...GG, { group_id: 'g9', name: 'Fresh' }] })
    api.put.mockResolvedValueOnce({ updated: ['a'], unchanged: [], missing: [], rejected: [] })
    await click(tid('portfolio-confirm-go'))
    expect(api.post).toHaveBeenCalledWith('/api/global-groups', { name: 'Fresh' })
    expect(api.put).toHaveBeenCalledWith('/api/global-groups/members', { session_ids: ['a'], group_id: 'g9' })
    expect(toastTexts().join('|')).toMatch(/Moved 1 session to Fresh \(1 project\)/)
  })
})

describe('selection bar: Move to global group (#2552 AC4)', () => {
  it('works across projects and a project-less session with ONE request and a counted toast', async () => {
    const r = await setup()
    await selectAll(['a', 'b', 'c', 'z'])
    const btn = tid('portfolio-selection-move-global')
    expect(btn.disabled).toBe(false)
    await click(btn)
    expect(qa('[role="menuitem"]', q('.pf-menu')).map((e) => e.getAttribute('data-key'))).toEqual(['gmove:g1', 'gmove:g2', 'gnew'])
    api.put.mockClear()
    api.put.mockResolvedValueOnce({ updated: ['a', 'b', 'c', 'z'], unchanged: [], missing: [], rejected: [] })
    await click(item('gmove:g2'))
    expect(api.put).toHaveBeenCalledTimes(1)
    expect(api.put).toHaveBeenCalledWith('/api/global-groups/members', { session_ids: ['a', 'b', 'c', 'z'], group_id: 'g2' })
    expect(toastTexts()).toContain('Moved 4 sessions to Onboarding (3 projects and no project)')
    expect(['a', 'b', 'c', 'z'].map((id) => r.sStore.sessions.get(id).global_group_id)).toEqual(['g2', 'g2', 'g2', 'g2'])
  })

  it('lists the failed sessions by name on a partial result and refetches', async () => {
    await setup()
    await selectAll(['a', 'b', 'c'])
    await click(tid('portfolio-selection-move-global'))
    api.put.mockResolvedValueOnce({ updated: ['a'], unchanged: [], missing: ['b'], rejected: ['c'] })
    api.get.mockClear()
    await click(item('gmove:g1'))
    expect(toastTexts().join('|')).toContain('Moved 1 of 3 to Billing; 2 not moved: b, c')
    expect(api.get).toHaveBeenCalledWith('/api/global-groups')
  })

  it('"No global group" removes; "New global group…" creates then assigns the whole selection in one request', async () => {
    await setup()
    await selectAll(['d', 'e'])
    await click(tid('portfolio-selection-move-global'))
    expect(qa('[role="menuitem"]', q('.pf-menu')).map((e) => e.getAttribute('data-key'))).toEqual(['gmove:none', 'gmove:g2', 'gnew'])
    api.put.mockResolvedValueOnce({ updated: ['d', 'e'], unchanged: [], missing: [], rejected: [] })
    await click(item('gmove:none'))
    expect(api.put).toHaveBeenLastCalledWith('/api/global-groups/members', { session_ids: ['d', 'e'], group_id: null })
    expect(toastTexts().join('|')).toContain('Removed 2 sessions from their global group (2 projects)')

    await click(tid('portfolio-selection-move-global'))
    await click(item('gnew'))
    await typeName('Next')
    api.post.mockResolvedValueOnce({ success: true, group: { group_id: 'g7', name: 'Next' }, groups: [...GG, { group_id: 'g7', name: 'Next' }] })
    api.put.mockResolvedValueOnce({ updated: ['d', 'e'], unchanged: [], missing: [], rejected: [] })
    await click(tid('portfolio-confirm-go'))
    expect(api.put).toHaveBeenLastCalledWith('/api/global-groups/members', { session_ids: ['d', 'e'], group_id: 'g7' })
  })

  it('the project group button keeps its single-project rule under the new name', async () => {
    await setup()
    await selectAll(['a', 'b'])
    expect(tid('portfolio-selection-move').textContent).toBe('Move to project group')
    expect(tid('portfolio-selection-move').disabled).toBe(true)
  })
})

describe('Options "Global groups" manager (#2552 AC2)', () => {
  it('lists every group with its program-wide count and offers the same actions', async () => {
    await setup()
    await click(tid('portfolio-options-button'))
    const sec = tid('portfolio-options-global-groups')
    expect(qa('.pf-gg-item', sec).map((e) => e.querySelector('.pf-gg-name').textContent + ':' + e.querySelector('.pf-gg-count').textContent)).toEqual(['Billing:2', 'Onboarding:0'])
    expect(tid('portfolio-gg-up', tid('portfolio-gg-g1')).disabled).toBe(true)
    await click(tid('portfolio-gg-delete', tid('portfolio-gg-g2')))
    expect(tid('portfolio-confirm-text').textContent).toBe("Delete 'Onboarding'? It has no sessions.")
    await click(tid('portfolio-confirm-cancel'))
    await click(tid('portfolio-gg-new'))
    expect(tid('portfolio-confirm-text').textContent).toBe('New global group')
  })
})
