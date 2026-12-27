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

// Issue #2554 (G6): "Promote to global group…" in the custom-group row menu, collision dialog, result toast.
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const sess = (id) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 3600000).toISOString() })
const project = { project_id: 'p1', name: 'Alpha', session_ids: ['a', 'b'], order: 0, kanban_groups: [{ group_id: 'k1', name: 'Billing' }], kanban_group_assignments: { a: 'k1', b: 'k1' } }
const q = (sel) => document.querySelector(sel)
const tid = (id, root = document) => root.querySelector(`[data-testid="${id}"]`)
const toastTexts = () => Array.from(document.querySelectorAll('[data-testid="portfolio-toast"] .pf-toast-text')).map((t) => t.textContent.replace(/\s+/g, ' ').trim())
const click = async (el) => { await fireEvent.click(el); await flushPromises() }
const promote = async () => { await click(tid('portfolio-menu-button', q('[data-group-key="cg:p1:k1"]'))); await click(tid('portfolio-menu-item-promote-group')) }
const result = (over = {}) => ({ success: true, created: true, group: { group_id: 'g9', name: 'Billing' }, groups: [{ group_id: 'g9', name: 'Billing' }], added: 2, skipped: 0, already_members: 0, added_session_ids: ['a', 'b'], ...over })

async function setup(groups = []) {
  localStorage.setItem('webui-portfolio-group', 'custom')
  __resetPortfolioViewOptions()
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([['p1', project]])
  useSessionStore(r.pinia).sessions = new Map([sess('a'), sess('b')].map((s) => [s.session_id, s]))
  const g = useGlobalGroupsStore(r.pinia)
  g.setGroups(groups)
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, g }
}

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ groups: [] })
})
afterEach(() => { document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove()) })

describe('promote a project group (#2554)', () => {
  it('free name: one create request, sessions patched, toast with counts', async () => {
    const r = await setup()
    api.post.mockResolvedValueOnce(result({ skipped: 1, added: 1, added_session_ids: ['a'] }))
    await promote()
    expect(api.post).toHaveBeenCalledWith('/api/global-groups/promote', { project_id: 'p1', project_group_id: 'k1', mode: 'create' })
    expect(useSessionStore(r.pinia).sessions.get('a').global_group_id).toBe('g9')
    expect(useSessionStore(r.pinia).sessions.get('b').global_group_id).toBeUndefined()
    expect(toastTexts().join('|')).toMatch(/Created global group Billing: 1 session added, 1 skipped/)
  })

  it('name taken by another group: the dialog offers merge or "X (Project)", never auto-merges', async () => {
    await setup([{ group_id: 'g1', name: 'billing' }])
    await promote()
    expect(api.post).not.toHaveBeenCalled()
    expect(tid('portfolio-confirm-text').textContent).toMatch(/"billing" already exists/)
    expect(tid('portfolio-confirm-go').textContent).toBe('Add to existing group billing')
    expect(tid('portfolio-confirm-secondary').textContent).toBe("Create 'Billing (Alpha)'")

    api.post.mockResolvedValueOnce(result({ created: false, group: { group_id: 'g1', name: 'billing' } }))
    await click(tid('portfolio-confirm-go'))
    expect(api.post).toHaveBeenCalledWith('/api/global-groups/g1/promote', { project_id: 'p1', project_group_id: 'k1', mode: 'merge' })
    expect(toastTexts().join('|')).toMatch(/Promoted to global group billing: 2 sessions added/)
  })

  it('the secondary action creates the suffixed name', async () => {
    await setup([{ group_id: 'g1', name: 'Billing' }])
    await promote()
    api.post.mockResolvedValueOnce(result({ group: { group_id: 'g8', name: 'Billing (Alpha)' } }))
    await click(tid('portfolio-confirm-secondary'))
    expect(api.post).toHaveBeenCalledWith('/api/global-groups/promote', { project_id: 'p1', project_group_id: 'k1', mode: 'create', name: 'Billing (Alpha)' })
  })

  it('a group already promoted from it is reused without a dialog; a server 409 opens the dialog', async () => {
    await setup([{ group_id: 'g1', name: 'Billing', promoted_from: { project_id: 'p1', group_id: 'k1' } }])
    api.post.mockResolvedValueOnce(result({ created: false, added: 0, added_session_ids: [], already_members: 2, group: { group_id: 'g1', name: 'Billing' } }))
    await promote()
    expect(tid('portfolio-confirm')).toBeNull()
    expect(toastTexts().join('|')).toMatch(/0 sessions added, 2 already in it/)
  })

  it('server name_taken for a group the list lacks: persistent error toast with the server message', async () => {
    await setup()
    api.post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 409, data: { detail: { code: 'name_taken', existing_group_id: 'g1', message: 'taken elsewhere' } } }))
    await promote()
    expect(tid('portfolio-confirm')).toBeNull()
    expect(toastTexts().join('|')).toMatch(/Could not promote group Billing: taken elsewhere/)
  })
})
