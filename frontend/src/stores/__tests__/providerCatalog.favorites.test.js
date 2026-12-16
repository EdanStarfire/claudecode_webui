import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn(() => null) }))

import { useProviderCatalogStore } from '@/stores/providerCatalog'

const entries = [
  { id: 'beta', models: [{ id: 'm2', litellm_model: 'x/2' }, { id: 'm1', litellm_model: 'x/1' }] },
  { id: 'alpha', models: [] },
]

describe('providerCatalog favorites', () => {
  let store
  beforeEach(() => {
    setActivePinia(createPinia())
    Object.values(apiMock).forEach(f => f.mockReset())
    store = useProviderCatalogStore()
  })

  it('legacy response without favorites means nothing favorited', async () => {
    apiMock.get.mockResolvedValue({ entries, pending_changes: false })
    await store.fetchEntries()
    expect(store.favorites).toEqual({ providers: [], models: {} })
    expect(store.sortedEntries.map(e => e.id)).toEqual(['alpha', 'beta'])
    expect(store.sortedModelsForEntry('beta').map(x => x.model.id)).toEqual(['m1', 'm2'])
  })

  it('optimistic toggle reorders immediately and never touches pending changes or refetches', async () => {
    apiMock.get.mockResolvedValue({ entries, pending_changes: false, favorites: { providers: [], models: {} } })
    await store.fetchEntries()
    apiMock.get.mockClear()
    let resolve
    apiMock.put.mockReturnValue(new Promise(r => { resolve = r }))
    const p = store.toggleFavoriteProvider('beta')
    expect(store.sortedEntries.map(e => e.id)).toEqual(['beta', 'alpha'])
    expect(store.isFavoriteProvider('beta')).toBe(true)
    resolve({ providers: ['beta'], models: {} })
    await p
    expect(apiMock.put).toHaveBeenCalledWith('/api/provider-catalog/favorites', { providers: ['beta'], models: {} })
    expect(apiMock.get).not.toHaveBeenCalled()
    expect(store.pendingChanges).toBe(false)
  })

  it('model toggle sorts the favorite first and removing it drops the key', async () => {
    apiMock.get.mockResolvedValue({ entries, favorites: {} })
    await store.fetchEntries()
    apiMock.put.mockImplementation(async (_u, doc) => doc)
    await store.toggleFavoriteModel('beta', 'm2')
    expect(store.sortedModelsForEntry('beta').map(x => x.model.id)).toEqual(['m2', 'm1'])
    expect(store.isFavoriteModel('beta', 'm2')).toBe(true)
    await store.toggleFavoriteModel('beta', 'm2')
    expect(store.favorites.models).toEqual({})
  })

  it('failed PUT rolls back and rethrows', async () => {
    apiMock.get.mockResolvedValue({ entries, favorites: { providers: ['alpha'], models: {} } })
    await store.fetchEntries()
    apiMock.put.mockRejectedValue(new Error('boom'))
    await expect(store.toggleFavoriteProvider('beta')).rejects.toThrow('boom')
    expect(store.favorites).toEqual({ providers: ['alpha'], models: {} })
  })

  it('serialises toggles so the last click wins', async () => {
    apiMock.get.mockResolvedValue({ entries, favorites: {} })
    await store.fetchEntries()
    apiMock.put.mockImplementation(async (_u, doc) => doc)
    await Promise.all([store.toggleFavoriteProvider('alpha'), store.toggleFavoriteProvider('beta')])
    expect(apiMock.put.mock.calls[1][1].providers).toEqual(['alpha', 'beta'])
    expect(store.favorites.providers).toEqual(['alpha', 'beta'])
  })
})
