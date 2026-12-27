import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import SessionActionsMenu from '@/components/legion/SessionActionsMenu.vue'
import { makeSession, makeProject } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.post.mockResolvedValue({})
  apiMock.put.mockResolvedValue({ success: true })
})

async function openMenu() {
  const toggle = screen.getByRole('button', { name: /session actions/i })
  await fireEvent.click(toggle)
}

describe('SessionActionsMenu', () => {
  it('shows Mark Unread (not Mark Read) for a reviewed session with completed work', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: null }
    })
    const { useSessionStore } = await import('@/stores/session')
    const sessionStore = useSessionStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({
      session_id: 'sess-1', last_completion_at: '2024-01-01T00:00:00Z', finished_turn_count: 1, read_up_to: 1
    }))
    // Not unreviewed -> canMarkUnread true, canMarkRead false
    vi.spyOn(sessionStore, 'isUnreviewed').mockReturnValue(false)

    await openMenu()

    expect(screen.queryByRole('menuitem', { name: /mark unread/i })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /^mark read/i })).toBeFalsy()
  })

  it('shows Mark Read (not Mark Unread) for an unreviewed session with completed work', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: null }
    })
    const { useSessionStore } = await import('@/stores/session')
    const sessionStore = useSessionStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({
      session_id: 'sess-1', last_completion_at: '2024-01-01T00:00:00Z', finished_turn_count: 1, read_up_to: 1
    }))
    vi.spyOn(sessionStore, 'isUnreviewed').mockReturnValue(true)

    await openMenu()

    expect(screen.queryByRole('menuitem', { name: /^mark read/i })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /mark unread/i })).toBeFalsy()
  })

  it('hides both mark read/unread when the session has never completed work', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: null }
    })
    const { useSessionStore } = await import('@/stores/session')
    const sessionStore = useSessionStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1', last_completion_at: null, finished_turn_count: 0, read_up_to: 0 }))

    await openMenu()

    expect(screen.queryByRole('menuitem', { name: /^mark read/i })).toBeFalsy()
    expect(screen.queryByRole('menuitem', { name: /mark unread/i })).toBeFalsy()
  })

  it('clicking Mark Read calls sessionStore.markRead', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: null }
    })
    const { useSessionStore } = await import('@/stores/session')
    const sessionStore = useSessionStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({
      session_id: 'sess-1', last_completion_at: '2024-01-01T00:00:00Z', finished_turn_count: 1, read_up_to: 1
    }))
    vi.spyOn(sessionStore, 'isUnreviewed').mockReturnValue(true)
    const markReadSpy = vi.spyOn(sessionStore, 'markRead').mockResolvedValue()

    await openMenu()
    await fireEvent.click(screen.getByRole('menuitem', { name: /^mark read/i }))

    expect(markReadSpy).toHaveBeenCalledWith('sess-1')
  })

  it('Move to lists Unassigned plus other groups, excluding the session\'s current group', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: 'proj-1' }
    })
    const { useSessionStore } = await import('@/stores/session')
    const { useProjectStore } = await import('@/stores/project')
    const sessionStore = useSessionStore(pinia)
    const projectStore = useProjectStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1' }))
    projectStore.projects.set('proj-1', makeProject({
      project_id: 'proj-1',
      kanban_groups: [{ group_id: 'g1', name: 'Urgent' }, { group_id: 'g2', name: 'Later' }],
      kanban_group_assignments: { 'sess-1': 'g1' }
    }))

    await openMenu()

    expect(screen.queryByRole('menuitem', { name: 'Unassigned' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Later' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Urgent' })).toBeFalsy()
  })

  it('Move to includes Unassigned-excluded when session already unassigned', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: 'proj-1' }
    })
    const { useSessionStore } = await import('@/stores/session')
    const { useProjectStore } = await import('@/stores/project')
    const sessionStore = useSessionStore(pinia)
    const projectStore = useProjectStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1' }))
    projectStore.projects.set('proj-1', makeProject({
      project_id: 'proj-1',
      kanban_groups: [{ group_id: 'g1', name: 'Urgent' }],
      kanban_group_assignments: {}
    }))

    await openMenu()

    expect(screen.queryByRole('menuitem', { name: 'Unassigned' })).toBeFalsy()
    expect(screen.queryByRole('menuitem', { name: 'Urgent' })).toBeTruthy()
  })

  it('clicking a Move to option calls projectStore.assignSessionKanbanGroup', async () => {
    const { pinia } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: 'proj-1' }
    })
    const { useSessionStore } = await import('@/stores/session')
    const { useProjectStore } = await import('@/stores/project')
    const sessionStore = useSessionStore(pinia)
    const projectStore = useProjectStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1' }))
    projectStore.projects.set('proj-1', makeProject({
      project_id: 'proj-1',
      kanban_groups: [{ group_id: 'g1', name: 'Urgent' }],
      kanban_group_assignments: {}
    }))
    const assignSpy = vi.spyOn(projectStore, 'assignSessionKanbanGroup').mockResolvedValue()

    await openMenu()
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Urgent' }))

    expect(assignSpy).toHaveBeenCalledWith('proj-1', 'sess-1', 'g1')
  })

  it('clicking New Session From This Configuration refreshes the session then navigates with seed params', async () => {
    const { pinia, router } = renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: 'proj-1' },
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/settings/session/:sessionId/general', component: { template: '<div />' } },
      ],
    })
    const { useSessionStore } = await import('@/stores/session')
    const sessionStore = useSessionStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1', project_id: 'proj-1' }))
    const fetchSpy = vi.spyOn(sessionStore, 'fetchSessionDetails').mockResolvedValue({})

    await openMenu()
    await fireEvent.click(screen.getByRole('menuitem', { name: /new session from this configuration/i }))
    await new Promise(r => setTimeout(r, 0))

    expect(fetchSpy).toHaveBeenCalledWith('sess-1')
    expect(router.currentRoute.value.path).toBe('/settings/session/__new__/general')
    expect(router.currentRoute.value.query).toEqual({ project_id: 'proj-1', seed_session_id: 'sess-1' })
  })

  it('hides the Move to section entirely when no projectId is provided', async () => {
    renderWithStores(SessionActionsMenu, {
      props: { sessionId: 'sess-1', projectId: null }
    })
    const { useSessionStore } = await import('@/stores/session')
    const sessionStore = useSessionStore()
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1' }))

    await openMenu()

    expect(screen.queryByText('Move to')).toBeFalsy()
  })
})

// Issue #2556: Global group items.
describe('SessionActionsMenu - Global group (issue #2556)', () => {
  const GG = [{ group_id: 'g1', name: 'Billing' }, { group_id: 'g2', name: 'Onboarding' }]
  async function mount(sessionExtra = {}, projectId = null) {
    const { pinia } = renderWithStores(SessionActionsMenu, { props: { sessionId: 'sess-1', projectId } })
    const { useSessionStore } = await import('@/stores/session')
    const { useGlobalGroupsStore } = await import('@/stores/globalGroups')
    const sessionStore = useSessionStore(pinia)
    sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1', ...sessionExtra }))
    const gStore = useGlobalGroupsStore(pinia)
    gStore.setGroups(GG)
    await openMenu()
    return { sessionStore, gStore }
  }

  it('lists the global groups (the current one omitted, No global group when assigned) and New global group…, also without a project', async () => {
    await mount({ global_group_id: 'g1' })
    expect(screen.getByText('Global group')).toBeTruthy()
    expect(screen.getByText('No global group')).toBeTruthy()
    expect(screen.getByText('Onboarding')).toBeTruthy()
    expect(screen.queryByText('Billing')).toBeFalsy()
    expect(screen.getByText('New global group…')).toBeTruthy()
  })

  it('moves the session with one PUT and patches it locally', async () => {
    const { sessionStore } = await mount()
    apiMock.put.mockResolvedValueOnce({ updated: ['sess-1'], unchanged: [], missing: [], rejected: [] })
    await fireEvent.click(screen.getByText('Billing'))
    expect(apiMock.put).toHaveBeenCalledWith('/api/global-groups/members', { session_ids: ['sess-1'], group_id: 'g1' })
    await vi.waitFor(() => expect(sessionStore.sessions.get('sess-1').global_group_id).toBe('g1'))
  })

  it('New global group… validates inline (duplicate), then creates and moves', async () => {
    await mount()
    await fireEvent.click(screen.getByText('New global group…'))
    const input = screen.getByLabelText('New global group name')
    await fireEvent.update(input, ' billing ')
    expect(screen.getByTestId('global-new-error').textContent).toMatch(/already exists/)
    expect(screen.getByTestId('global-new-create').disabled).toBe(true)
    await fireEvent.update(input, 'Fresh')
    apiMock.post.mockResolvedValueOnce({ success: true, group: { group_id: 'g9', name: 'Fresh' }, groups: [...GG, { group_id: 'g9', name: 'Fresh' }] })
    apiMock.put.mockResolvedValueOnce({ updated: ['sess-1'], unchanged: [], missing: [], rejected: [] })
    await fireEvent.click(screen.getByTestId('global-new-create'))
    await vi.waitFor(() => expect(apiMock.put).toHaveBeenCalledWith('/api/global-groups/members', { session_ids: ['sess-1'], group_id: 'g9' }))
    expect(apiMock.post).toHaveBeenCalledWith('/api/global-groups', { name: 'Fresh' })
  })

  it('is not offered for an ephemeral session', async () => {
    await mount({ is_ephemeral: true })
    expect(screen.queryByText('Global group')).toBeFalsy()
  })
})
