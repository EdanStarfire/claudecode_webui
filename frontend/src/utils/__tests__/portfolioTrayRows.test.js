import { describe, it, expect, vi, afterEach } from 'vitest'
import { findGroupFor, versionNumberIn, fallbackAfterRemoval, formatStamp } from '../portfolioTray'
import { popoutResource, popoutResourceDiff, isSameOriginResourceUrl } from '../resourcePopout'

const g = { resource_id: 'c', version_count: 3, versions: [{ resource_id: 'c', version_number: 3 }, { resource_id: 'b', version_number: 2 }, { resource_id: 'a', version_number: 1 }] }

describe('row helpers (#2593)', () => {
  it('finds a group by any of its version ids', () => {
    expect(findGroupFor([g], 'a')).toBe(g)
    expect(findGroupFor([g], 'zz')).toBe(null)
    expect(findGroupFor([g], undefined)).toBe(null)
  })
  it('uses the live list number, else the entry own', () => {
    expect(versionNumberIn(g, { resource_id: 'b', version_number: 9 })).toBe(2)
    expect(versionNumberIn(null, { resource_id: 'b', version_number: 9 })).toBe(9)
    expect(versionNumberIn(null, { resource_id: 'b' })).toBe(1)
  })
  it('falls back to the newest remaining version after a removal', () => {
    expect(fallbackAfterRemoval([g], 'c').resource_id).toBe('b')
    expect(fallbackAfterRemoval([g], 'a').resource_id).toBe('c')
    expect(fallbackAfterRemoval([{ resource_id: 'x' }], 'x')).toBe(null)
    expect(fallbackAfterRemoval([], 'x')).toBe(null)
  })
  it('formats a stamp, empty when unknown', () => {
    expect(formatStamp(0)).toBe('')
    expect(formatStamp(1766000000)).toMatch(/\d{2}:\d{2}/)
  })
})

describe('pop-out URLs', () => {
  afterEach(() => vi.restoreAllMocks())
  it('only same-origin resource URLs are accepted by the pop-out routes', () => {
    expect(isSameOriginResourceUrl('/api/sessions/s/resources/r')).toBe(true)
    expect(isSameOriginResourceUrl('/api/projects/p/archives/s/a/resources/r')).toBe(true)
    expect(isSameOriginResourceUrl('https://evil.example/api/sessions/x')).toBe(false)
    expect(isSameOriginResourceUrl('//evil.example/api/sessions/x')).toBe(false)
  })
  it('opens the diff route with both URLs and timestamps, noopener', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    popoutResourceDiff({ oldUrl: '/api/sessions/s/resources/a', newUrl: '/api/sessions/s/resources/b', label: 'plan.md — v1 → v2', oldTs: 1, newTs: 2 })
    const [url, target, feats] = open.mock.calls[0]
    expect(url).toContain('#/resource-diff?')
    const params = new URLSearchParams(url.split('?').pop())
    expect(params.get('old')).toBe('/api/sessions/s/resources/a')
    expect(params.get('oldTs')).toBe('1')
    expect(target).toBe('_blank')
    expect(feats).toContain('noopener')
  })
  it('direct types open the serving URL, the rest the resource-view route', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    popoutResource({ url: '/api/sessions/s/resources/a', title: 't', direct: true })
    expect(open.mock.calls[0][0]).toBe('/api/sessions/s/resources/a')
    popoutResource({ url: '/api/sessions/s/resources/a', title: 't', direct: false })
    expect(open.mock.calls[1][0]).toContain('#/resource-view?')
  })
})
