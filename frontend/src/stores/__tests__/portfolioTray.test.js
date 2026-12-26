import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { usePortfolioTrayStore, trayKey, RESOURCE_LIMIT } from '../portfolioTray'
import { useResourceStore } from '../resource'
import { useLinksStore } from '../links'
import { apiGet, apiDelete } from '@/utils/api'
import {
  sortLinksNewestFirst, filterByKey, resourceSearchKey, linkSearchKey, isThisTurn, mergeRegisteredResource,
} from '@/utils/portfolioTray'

vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: vi.fn(), apiDelete: vi.fn() }))

const res = (id, name, ts, extra = {}) => ({ resource_id: id, title: name, original_name: name, timestamp: ts, ...extra })
const link = (label, first, last = first) => ({ label, url: `https://x/${label}`, registered_at: last, first_registered_at: first })
let store
beforeEach(() => { setActivePinia(createPinia()); store = usePortfolioTrayStore(); apiGet.mockReset(); apiDelete.mockReset() })

describe('portfolioTray store', () => {
  it('loads resources (limit 500) and links in parallel, links newest first by first registration', async () => {
    apiGet.mockImplementation(async (url) => url.endsWith('/links')
      ? { links: [link('old', '2026-01-01'), link('new', '2026-02-01', '2026-03-01'), { label: 'legacy', url: 'u', registered_at: '2026-01-15' }] }
      : { resources: [res('a', 'a.md', 1)], total: 1, has_more: false })
    const key = await store.load('s1')
    expect(key).toBe('session:s1')
    expect(apiGet).toHaveBeenCalledWith('/api/sessions/s1/resources', { params: { limit: RESOURCE_LIMIT, sort: 'newest' } })
    const e = store.entryOf(key)
    expect(e.status).toBe('ready')
    expect(e.links.map((l) => l.label)).toEqual(['new', 'legacy', 'old'])
    expect(e.resourceKeys.get('a')).toBe(resourceSearchKey(res('a', 'a.md', 1)))
  })

  it('archived runs use explicit archive URLs, skip links and are read-only', async () => {
    apiGet.mockResolvedValue({ resources: [], total: 0, has_more: false })
    const key = await store.load('s1', { projectId: 'p', archiveId: 'ar' })
    expect(key).toBe(trayKey('s1', { projectId: 'p', archiveId: 'ar' }))
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet.mock.calls[0][0]).toBe('/api/projects/p/archives/s1/ar/resources')
    expect(store.entryOf(key).readOnly).toBe(true)
  })

  it('never touches the gallery store', async () => {
    const gallery = useResourceStore()
    const before = JSON.stringify([gallery.currentFilter, [...gallery.resourcesBySession]])
    apiGet.mockResolvedValue({ resources: [res('a', 'a.md', 1)], links: [], total: 1 })
    await store.load('s1')
    store.onResourceRegistered('s1', res('b', 'b.md', 2))
    expect(JSON.stringify([gallery.currentFilter, [...gallery.resourcesBySession]])).toBe(before)
  })

  it('folds a registered resource in place (new group, new version) without refetching', async () => {
    apiGet.mockResolvedValue({ resources: [res('a', 'a.md', 1)], links: [], total: 1 })
    await store.load('s1')
    apiGet.mockClear()
    store.onResourceRegistered('s1', res('b', 'b.md', 2, { original_path: '/secret' }))
    let e = store.entryOf('session:s1')
    expect(e.groups.map((g) => g.resource_id)).toEqual(['b', 'a'])
    expect(e.total).toBe(2)
    expect(e.groups[0]).not.toHaveProperty('original_path')
    store.onResourceRegistered('s1', res('a2', 'A.md', 3))
    e = store.entryOf('session:s1')
    expect(e.groups[0]).toMatchObject({ resource_id: 'a2', version_count: 2 })
    expect(e.groups[0].versions.map((v) => [v.resource_id, v.version_number])).toEqual([['a2', 2], ['a', 1]])
    expect(e.total).toBe(2)
    store.onResourceRegistered('s1', res('a2', 'A.md', 3)) // duplicate event
    expect(store.entryOf('session:s1').groups[0].versions).toHaveLength(2)
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('refetches on resource removal and ignores events for sessions that were never loaded', async () => {
    store.onResourceRegistered('nope', res('a', 'a', 1))
    expect(await store.onResourceRemoved('nope')).toBeNull()
    apiGet.mockResolvedValue({ resources: [res('a', 'a.md', 1)], links: [], total: 1 })
    await store.load('s1')
    apiGet.mockClear()
    apiGet.mockResolvedValue({ resources: [], links: [], total: 0 })
    await store.onResourceRemoved('s1')
    expect(apiGet).toHaveBeenCalled()
    expect(store.entryOf('session:s1').groups).toEqual([])
  })

  it('keeps links in sync on link events and deletes by label', async () => {
    apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links: [link('a', '2026-01-01')] } : { resources: [], total: 0 }))
    await store.load('s1')
    store.onLinkRegistered('s1', { label: 'a', url: 'https://new', registered_at: '2026-05-01' })
    let links = store.entryOf('session:s1').links
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ url: 'https://new', first_registered_at: '2026-01-01' })
    store.onLinkRegistered('s1', link('b', '2026-02-01'))
    expect(store.entryOf('session:s1').links.map((l) => l.label)).toEqual(['b', 'a'])
    apiDelete.mockResolvedValue({})
    await store.removeLink('s1', 'a/b?')
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/s1/links', { params: { label: 'a/b?' } })
    store.onLinkRemoved('s1', 'a')
    expect(store.entryOf('session:s1').links.map((l) => l.label)).toEqual(['b'])
  })

  it('deleting a resource calls the existing DELETE then refetches', async () => {
    apiGet.mockResolvedValue({ resources: [], links: [], total: 0 })
    await store.load('s1')
    apiDelete.mockResolvedValue({})
    apiGet.mockClear()
    await store.removeResource('s1', 'r1')
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/s1/resources/r1')
    expect(apiGet).toHaveBeenCalled()
  })

  it('a later load supersedes an earlier in-flight one; errors keep the entry', async () => {
    let first
    apiGet.mockImplementationOnce(() => new Promise((r) => { first = r }))
    apiGet.mockImplementationOnce(async () => ({ links: [] }))
    const p1 = store.load('s1')
    apiGet.mockResolvedValue({ resources: [res('z', 'z', 1)], links: [], total: 1 })
    await store.load('s1')
    first({ resources: [res('old', 'old', 1)], total: 1 })
    await p1
    expect(store.entryOf('session:s1').groups[0].resource_id).toBe('z')
    apiGet.mockRejectedValue(new Error('boom'))
    await store.refresh('session:s1')
    expect(store.entryOf('session:s1')).toMatchObject({ status: 'error', error: 'boom' })
  })

  it('reuse joins a load already running for the key; without it a later load supersedes', async () => {
    apiGet.mockResolvedValue({ resources: [], links: [], total: 0 })
    const a = store.load('s1', null, { reuse: true })
    const b = store.load('s1', null, { reuse: true })
    await Promise.all([a, b])
    expect(apiGet).toHaveBeenCalledTimes(2) // one resources + one links call, not four
  })

  it('server search stores results for lists beyond the loaded page', async () => {
    apiGet.mockResolvedValue({ resources: [], links: [], total: 600, has_more: true })
    await store.load('s1')
    apiGet.mockResolvedValue({ resources: [res('m', 'match.md', 1)], total: 1 })
    await store.searchRemote('session:s1', ' match ')
    expect(apiGet).toHaveBeenLastCalledWith('/api/sessions/s1/resources', { params: { limit: 500, sort: 'newest', search: 'match' } })
    expect(store.entryOf('session:s1').search.groups).toHaveLength(1)
    await store.searchRemote('session:s1', '')
    expect(store.entryOf('session:s1').search).toBeNull()
  })

  it('links store removeLink drops by exact label', () => {
    const links = useLinksStore()
    links.addLink('s1', link('a', '1'))
    links.addLink('s1', link('b', '2'))
    links.removeLink('s1', 'a')
    expect(links.linksForSession('s1').map((l) => l.label)).toEqual(['b'])
  })
})

describe('portfolioTray utils', () => {
  it('filters on title/filename and label/URL, case-insensitively', () => {
    const items = [res('1', 'Report.md', 1, { title: 'Quarterly' }), res('2', 'notes.txt', 2)]
    const keyOf = (r) => resourceSearchKey(r)
    expect(filterByKey(items, keyOf, 'QUART')).toHaveLength(1)
    expect(filterByKey(items, keyOf, 'notes.TXT')).toHaveLength(1)
    expect(filterByKey(items, keyOf, '  ')).toBe(items)
    expect(filterByKey([link('Docs', '1')], linkSearchKey, 'https://x/d')).toHaveLength(1)
  })
  it('sorts links by first registration newest first, stable for ties', () => {
    const out = sortLinksNewestFirst([link('a', '1'), link('b', '1'), link('c', '2')])
    expect(out.map((l) => l.label)).toEqual(['c', 'b', 'a'])
  })
  it('tags this-turn groups across all versions', () => {
    const g = { resource_id: 'v2', versions: [{ resource_id: 'v2' }, { resource_id: 'v1' }] }
    expect(isThisTurn(g, new Set(['v1']))).toBe(true)
    expect(isThisTurn(g, new Set(['x']))).toBe(false)
    expect(isThisTurn(g, null)).toBe(false)
  })
  it('merge ignores resources without id', () => {
    const groups = [res('a', 'a', 1)]
    expect(mergeRegisteredResource(groups, {})).toBe(groups)
  })
})
