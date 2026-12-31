import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { api } from '@/utils/api'
import { useGlobalGroupsStore } from '../globalGroups'
import { useSessionStore } from '../session'

vi.mock('@/utils/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }, getAuthToken: vi.fn() }))

beforeEach(() => { setActivePinia(createPinia()); api.get.mockReset() })

describe('globalGroups store (#2551)', () => {
  it('loads the list and reports loaded; a failure keeps the list and reports failed', async () => {
    const store = useGlobalGroupsStore()
    api.get.mockResolvedValueOnce({ groups: [{ group_id: 'g1', name: 'A', member_count: 2 }, { name: 'bad' }] })
    await store.fetchGroups()
    expect(store.status).toBe('loaded')
    expect(store.groups.map((g) => g.group_id)).toEqual(['g1'])
    api.get.mockRejectedValueOnce(new Error('x'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await store.fetchGroups()
    expect(store.status).toBe('failed')
    expect(store.groups).toHaveLength(1)
  })
  it('an event list wins over an older in-flight fetch', async () => {
    const store = useGlobalGroupsStore()
    let resolve
    api.get.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    const p = store.fetchGroups()
    store.setGroups([{ group_id: 'g2', name: 'New' }])
    resolve({ groups: [{ group_id: 'g1', name: 'Old' }] })
    await p
    expect(store.groups.map((g) => g.group_id)).toEqual(['g2'])
  })
  it('setGroups and applyAssignments set the list and patch session.global_group_id locally', () => {
    const store = useGlobalGroupsStore()
    const sessions = useSessionStore()
    sessions.sessions = new Map([['s1', { session_id: 's1', global_group_id: null }], ['s2', { session_id: 's2', global_group_id: 'g1' }]])
    store.setGroups([{ group_id: 'g1', name: 'A' }])
    store.applyAssignments([{ session_id: 's1', group_id: 'g1' }, { session_id: 's2', group_id: null }, { session_id: 'nope', group_id: 'g1' }])
    expect(sessions.sessions.get('s1').global_group_id).toBe('g1')
    expect(sessions.sessions.get('s2').global_group_id).toBeNull()
    expect(store.groups.map((g) => g.group_id)).toEqual(['g1'])
  })
})
