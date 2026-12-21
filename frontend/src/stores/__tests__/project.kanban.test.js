import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { makeProject } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
})

async function storeWithGroups() {
  const { useProjectStore } = await import('@/stores/project')
  const store = useProjectStore()
  store.projects.set('p1', makeProject({
    project_id: 'p1',
    kanban_groups: [{ group_id: 'a', name: 'A' }, { group_id: 'b', name: 'B' }, { group_id: 'c', name: 'C' }]
  }))
  return store
}

const order = (store) => store.projects.get('p1').kanban_groups.map(g => g.group_id)

describe('projectStore.moveKanbanGroup (issue #2441)', () => {
  it('moves a group down and persists the new order', async () => {
    apiMock.put.mockResolvedValue({})
    const store = await storeWithGroups()
    await store.moveKanbanGroup('p1', 'a', 1)
    expect(apiMock.put).toHaveBeenCalledWith('/api/projects/p1/kanban-groups/reorder', { group_ids: ['b', 'a', 'c'] })
    expect(order(store)).toEqual(['b', 'a', 'c'])
  })

  it('moves a group up', async () => {
    apiMock.put.mockResolvedValue({})
    const store = await storeWithGroups()
    await store.moveKanbanGroup('p1', 'c', -1)
    expect(order(store)).toEqual(['a', 'c', 'b'])
  })

  it('is a no-op at the edges and for unknown ids', async () => {
    const store = await storeWithGroups()
    await store.moveKanbanGroup('p1', 'a', -1)
    await store.moveKanbanGroup('p1', 'c', 1)
    await store.moveKanbanGroup('p1', 'zzz', 1)
    await store.moveKanbanGroup('nope', 'a', 1)
    expect(apiMock.put).not.toHaveBeenCalled()
    expect(order(store)).toEqual(['a', 'b', 'c'])
  })

  it('rejects and keeps the order when the request fails', async () => {
    apiMock.put.mockRejectedValue(new Error('fail'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = await storeWithGroups()
    await expect(store.moveKanbanGroup('p1', 'a', 1)).rejects.toThrow('fail')
    expect(order(store)).toEqual(['a', 'b', 'c'])
  })

  it('canMoveKanbanGroup reflects position', async () => {
    const store = await storeWithGroups()
    expect(store.canMoveKanbanGroup('p1', 'a', -1)).toBe(false)
    expect(store.canMoveKanbanGroup('p1', 'a', 1)).toBe(true)
    expect(store.canMoveKanbanGroup('p1', 'c', 1)).toBe(false)
    expect(store.canMoveKanbanGroup('p1', 'zzz', 1)).toBe(false)
    expect(store.canMoveKanbanGroup('nope', 'a', 1)).toBe(false)
  })
})
