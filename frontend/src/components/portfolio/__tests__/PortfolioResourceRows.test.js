import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioResourceRow from '../PortfolioResourceRow.vue'
import PortfolioLinkRow from '../PortfolioLinkRow.vue'
import PortfolioTurnResources from '../PortfolioTurnResources.vue'
import PortfolioTurnLinks from '../PortfolioTurnLinks.vue'
import ResourceFullView from '@/components/common/ResourceFullView.vue'
import { useResourceStore } from '@/stores/resource'
import { usePortfolioTrayStore, trayKey } from '@/stores/portfolioTray'
import { useDiffStore } from '@/stores/diff'
import { apiGet, apiDelete } from '@/utils/api'
import { createPortfolioEsc, ESC_PRIORITY, PORTFOLIO_ESC } from '@/composables/usePortfolioEsc'
import { PORTFOLIO_ICONS } from '@/utils/portfolioIcons'

vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: vi.fn(), apiDelete: vi.fn(), getAuthToken: vi.fn(() => '') }))
vi.mock('@/components/common/MarkdownView.vue', () => ({ default: { props: ['content'], template: '<div>{{ content }}</div>' } }))

// Issue #2593 (PR B): shared resource/link rows, two-click delete, version list, viewer "Viewing vX of N", diff popup layer.
const TS = 1766000000
const ver = (id, n, extra = {}) => ({ resource_id: id, title: 'Plan', original_name: 'plan.md', format: 'md', mime_type: 'text/markdown', version_number: n, timestamp: TS + n * 3600, ...extra })
const group = (n = 3) => {
  const versions = Array.from({ length: n }, (_, i) => ver(`v${n - i}`, n - i))
  return { ...versions[0], version_count: n, versions }
}
const q = (sel) => document.querySelector(sel)
const qa = (sel) => Array.from(document.querySelectorAll(sel))
const tid = (id) => q(`[data-testid="${id}"]`)
const click = async (el) => { await fireEvent.click(el); await flushPromises() }
const loaded = (r, groups, links = []) => {
  const tray = usePortfolioTrayStore(r.pinia)
  apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links } : { resources: groups, total: groups.length }))
  return tray.load('s1')
}
let errSpy
beforeEach(() => { apiGet.mockReset(); apiDelete.mockReset(); errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers(); errSpy.mockRestore() })

describe('PortfolioResourceRow', () => {
  it('has the icon actions, each named after the file, and no word buttons', async () => {
    const g = group(3)
    renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1', showAdd: true } })
    const labels = qa('.pf-rrow-btns [aria-label]').map((e) => e.getAttribute('aria-label'))
    expect(labels).toEqual(expect.arrayContaining([
      'Open Plan in full view', 'Open Plan in a new tab', 'Download Plan', 'Add Plan to chat', 'Delete Plan']))
    for (const e of qa('.pf-rrow-btns button, .pf-rrow-btns a')) expect(e.getAttribute('title')).toBe(e.getAttribute('aria-label'))
    expect(tid('row-download').getAttribute('href')).toContain('/api/sessions/s1/resources/v3/download')
    expect(tid('row-diff')).toBe(null) // the latest version has nothing to compare against
    expect(Object.keys(PORTFOLIO_ICONS)).toEqual(expect.arrayContaining(['eye', 'out', 'download', 'trash', 'diff', 'copy', 'paperclip']))
  })

  it('the vN badge only exists for several versions and expands them newest first with timestamps and per-version actions', async () => {
    const single = { ...ver('a', 1), version_count: 1 }
    const r1 = renderWithStores(PortfolioResourceRow, { props: { resource: single, sessionId: 's1' } })
    expect(tid('row-versions-toggle')).toBe(null)
    r1.wrapper.unmount()
    const g = group(3)
    renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1' } })
    const toggle = tid('row-versions-toggle')
    expect(toggle.textContent).toBe('v3')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(tid('resource-versions')).toBe(null)
    await click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const rows = qa('[data-testid="resource-versions"] [data-testid="resource-row"]')
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => r.querySelector('time').getAttribute('aria-label')).map((l) => l.split(',')[0])).toEqual(['v3', 'v2', 'v1'])
    // diff only on versions older than the latest
    expect(rows.map((r) => !!r.querySelector('[data-testid="row-diff"]'))).toEqual([false, true, true])
    await click(toggle)
    expect(tid('resource-versions')).toBe(null)
  })

  it('no diff icon for non-text versions (images)', () => {
    const img = (id, n) => ({ resource_id: id, title: 'Shot', original_name: 'shot.png', format: 'png', mime_type: 'image/png', is_image: true, version_number: n, timestamp: TS })
    const versions = [img('b', 2), img('a', 1)]
    const g = { ...versions[0], version_count: 2, versions }
    renderWithStores(PortfolioResourceRow, { props: { resource: versions[1], group: g, sessionId: 's1' } })
    expect(tid('row-diff')).toBe(null)
  })

  it('"this turn" is a text tag; a read-only row has no delete', () => {
    const g = group(1)
    renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1', thisTurn: true, readOnly: true } })
    expect(tid('row-this-turn').textContent).toBe('this turn')
    expect(tid('row-delete')).toBe(null)
  })

  it('Open pins the viewer to exactly that version', async () => {
    const g = group(3)
    const r = renderWithStores(PortfolioResourceRow, { props: { resource: g.versions[1], group: g, sessionId: 's1' } })
    await click(tid('row-open'))
    const rs = useResourceStore(r.pinia)
    expect(rs.fullViewOpen).toBe(true)
    expect(rs.currentFullViewResource.resource_id).toBe('v2')
  })
})

describe('two-click delete', () => {
  const mountRow = () => {
    const g = group(1)
    return renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1' } })
  }
  it('first click arms and announces, second click deletes', async () => {
    const r = mountRow()
    await loaded(r, [group(1)])
    apiDelete.mockResolvedValue({})
    await click(tid('row-delete'))
    expect(apiDelete).not.toHaveBeenCalled()
    expect(tid('row-delete').textContent).toContain('Delete?')
    expect(tid('row-delete').getAttribute('aria-label')).toBe('Press again to delete Plan')
    expect(q('.pf-del [aria-live="assertive"]').textContent).toBe('Press again to delete Plan. Escape cancels.')
    await click(tid('row-delete'))
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/s1/resources/v1')
  })
  it('disarms after 5 s and on blur', async () => {
    vi.useFakeTimers()
    mountRow()
    await click(tid('row-delete'))
    vi.advanceTimersByTime(5001); await flushPromises()
    expect(tid('row-delete').getAttribute('aria-label')).toBe('Delete Plan')
    await click(tid('row-delete'))
    await fireEvent.blur(tid('row-delete'))
    expect(tid('row-delete').getAttribute('aria-label')).toBe('Delete Plan')
  })
  it('Escape cancels only the confirm; the layer below stays', async () => {
    const esc = createPortfolioEsc()
    const below = vi.fn()
    esc.register({ id: 'below', priority: ESC_PRIORITY.turnPanel, isOpen: () => true, close: below })
    const g = group(1)
    renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1' }, provide: { [PORTFOLIO_ESC]: esc } })
    expect(ESC_PRIORITY.rowConfirm).toBeGreaterThan(ESC_PRIORITY.resourceDiff)
    expect(ESC_PRIORITY.resourceDiff).toBeGreaterThan(ESC_PRIORITY.resourceViewer)
    expect(ESC_PRIORITY.resourceViewer).toBeGreaterThan(ESC_PRIORITY.panelMenu)
    await click(tid('row-delete'))
    // one registry: Esc closes only the armed confirm (highest priority); the next Esc reaches the layer below
    await fireEvent.keyDown(document.body, { key: 'Escape' })
    await flushPromises()
    expect(tid('row-delete').getAttribute('aria-label')).toBe('Delete Plan')
    expect(below).not.toHaveBeenCalled()
    await fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(below).toHaveBeenCalledTimes(1)
    esc.dispose()
  })
  it('deleting the version open in the viewer re-pins to the newest remaining version', async () => {
    const g = group(3)
    const r = renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1' } })
    await loaded(r, [g])
    const rs = useResourceStore(r.pinia)
    rs.openFullViewForResource('s1', g)
    apiDelete.mockResolvedValue({})
    apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links: [] } : { resources: [], total: 0 }))
    await click(tid('row-delete')); await click(tid('row-delete'))
    expect(rs.fullViewOpen).toBe(true)
    expect(rs.fullViewPinnedResource.resource_id).toBe('v2')
  })
  it('deleting the only version closes the viewer', async () => {
    const g = group(1)
    const r = renderWithStores(PortfolioResourceRow, { props: { resource: g, group: g, sessionId: 's1' } })
    await loaded(r, [g])
    const rs = useResourceStore(r.pinia)
    rs.openFullViewForResource('s1', g)
    apiDelete.mockResolvedValue({})
    apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links: [] } : { resources: [], total: 0 }))
    await click(tid('row-delete')); await click(tid('row-delete'))
    expect(rs.fullViewOpen).toBe(false)
  })
})

describe('PortfolioLinkRow', () => {
  it('http(s) links open in a new tab; other schemes are plain text; copy and delete are icons', async () => {
    const r = renderWithStores(PortfolioLinkRow, { props: { link: { label: 'Docs', url: 'https://x.example/d' } } })
    expect(tid('link-open-name').getAttribute('href')).toBe('https://x.example/d')
    expect(tid('link-open-name').getAttribute('rel')).toContain('noopener')
    expect(tid('link-open').getAttribute('aria-label')).toBe('Open Docs')
    expect(tid('link-copy').getAttribute('aria-label')).toBe('Copy Docs URL')
    expect(tid('row-delete').getAttribute('aria-label')).toBe('Delete Docs')
    r.wrapper.unmount()
    renderWithStores(PortfolioLinkRow, { props: { link: { label: 'Bad', url: 'javascript:alert(1)' } } })
    expect(tid('link-open-name')).toBe(null)
    expect(tid('link-open')).toBe(null)
    expect(q('[data-testid="link-row"]').textContent).toContain('javascript:alert(1)')
  })
  it('copy writes the URL', async () => {
    const writeText = vi.fn().mockResolvedValue()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderWithStores(PortfolioLinkRow, { props: { link: { label: 'Docs', url: 'https://x.example/d' } } })
    await click(tid('link-copy'))
    expect(writeText).toHaveBeenCalledWith('https://x.example/d')
    expect(tid('link-copy').getAttribute('aria-label')).toBe('Copied Docs URL')
  })
})

describe('per-turn blocks', () => {
  it('resources: shared rows, no inline preview, a version deleted since the turn was read disappears', async () => {
    const g = group(2)
    const turnRes = [{ ...g.versions[0], marker: 'new', version_count: 2 }, { resource_id: 'gone', title: 'Old', original_name: 'old.md', version_number: 1, version_count: 1 }]
    apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links: [] } : { resources: [g], total: 1 }))
    renderWithStores(PortfolioTurnResources, { props: { resources: turnRes, sessionId: 's1' } })
    expect(qa('[data-testid="turn-resource"]')).toHaveLength(2) // before the list is loaded: everything the turn says
    await flushPromises()
    expect(qa('[data-testid="turn-resource"]')).toHaveLength(1)
    expect(tid('turn-resources').querySelector('h4').textContent).toContain('1')
    expect(tid('row-versions-toggle')).not.toBe(null) // history comes from the tray list
    expect(tid('turn-res-preview')).toBe(null)
  })
  it('a list kept from an earlier visit does not hide a resource until it was reloaded', async () => {
    const g = group(1)
    apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links: [] } : { resources: [], total: 0 })) // the reload finds nothing
    const r = renderWithStores(PortfolioTurnResources, { props: { resources: [{ ...g, marker: 'new' }], sessionId: 's1' } })
    const tray = usePortfolioTrayStore(r.pinia)
    await flushPromises()
    expect(tray.entryOf(trayKey('s1')).status).toBe('ready')
    expect(qa('[data-testid="turn-resource"]')).toHaveLength(0) // reloaded and really gone
    r.wrapper.unmount()
    // a stale entry (loaded before this mount) with a reload still pending shows everything the turn says
    let release
    apiGet.mockImplementation(() => new Promise((res) => { release = res }))
    renderWithStores(PortfolioTurnResources, { props: { resources: [{ ...g, marker: 'new' }], sessionId: 's1' } })
    await flushPromises()
    expect(qa('[data-testid="turn-resource"]')).toHaveLength(1)
    release({ resources: [], links: [], total: 0 })
  })
  it('links: shared rows; delete goes through the tray store and the row disappears', async () => {
    const links = [{ label: 'Docs', url: 'https://x.example/d', registered_at: 'a', first_registered_at: 'a' }]
    apiGet.mockImplementation(async (url) => (url.endsWith('/links') ? { links } : { resources: [], total: 0 }))
    apiDelete.mockResolvedValue({})
    const r = renderWithStores(PortfolioTurnLinks, { props: { links: [{ label: 'Docs', url: 'https://old.example' }, { label: 'Gone', url: 'https://g.example' }], sessionId: 's1' } })
    await flushPromises()
    expect(qa('[data-testid="link-row"]')).toHaveLength(1)
    expect(q('[data-testid="link-row"]').textContent).toContain('https://x.example/d') // the current URL
    await click(tid('row-delete')); await click(tid('row-delete'))
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/s1/links', { params: { label: 'Docs' } })
    expect(qa('[data-testid="link-row"]')).toHaveLength(0)
    expect(usePortfolioTrayStore(r.pinia).entryOf(trayKey('s1')).links).toEqual([])
  })
  it('an archived run shows links read-only and never reads the live list', async () => {
    renderWithStores(PortfolioTurnLinks, { props: { links: [{ label: 'Docs', url: 'https://x.example/d' }], sessionId: '', readOnly: true } })
    await flushPromises()
    expect(apiGet).not.toHaveBeenCalled()
    expect(tid('row-delete')).toBe(null)
  })
})

describe('viewer: Viewing vX of N', () => {
  const mountViewer = async (pinned, groups) => {
    const r = renderWithStores(ResourceFullView)
    await loaded(r, groups)
    useResourceStore(r.pinia).openFullViewForResource('s1', pinned)
    await flushPromises()
    return r
  }
  it('shows the number and a Back to latest button on an older version', async () => {
    const g = group(3)
    const r = await mountViewer(g.versions[1], [g])
    expect(tid('viewer-version').textContent).toContain('Viewing v2 of 3')
    await click(tid('viewer-back-latest'))
    expect(useResourceStore(r.pinia).fullViewPinnedResource.resource_id).toBe('v3')
    expect(tid('viewer-version').textContent).toContain('Viewing v3 of 3')
    expect(tid('viewer-back-latest')).toBe(null)
  })
  it('is absent for a file with one version; the pop-out is an icon with a name', async () => {
    const g = group(1)
    await mountViewer(g, [g])
    expect(tid('viewer-version')).toBe(null)
    const p = tid('viewer-popout')
    expect(p.getAttribute('aria-label')).toBe('Open in a new tab')
    expect(p.textContent.trim()).toBe('')
  })
})

describe('version diff popup', () => {
  it('opens through the row with counts, both timestamps and the pop-out URLs', async () => {
    const g = group(2)
    const r = renderWithStores(PortfolioResourceRow, { props: { resource: g.versions[1], group: g, sessionId: 's1' } })
    const rs = useResourceStore(r.pinia)
    vi.spyOn(rs, 'fetchTextContent').mockImplementation(async (_s, id) => (id === 'v1' ? 'a\nb\n' : 'a\nc\nd\n'))
    vi.spyOn(rs, 'getTextContent').mockReturnValue(null)
    await click(tid('row-diff'))
    const d = useDiffStore(r.pinia)
    expect(d.fullViewOpen).toBe(true)
    expect(d.fullViewRef).toBe('resource-diff:v1:v2')
    const meta = [...d.fileDiffCache.values()][0].meta
    expect(meta).toMatchObject({ added: 2, removed: 1, oldTimestamp: TS + 3600, newTimestamp: TS + 7200 })
    expect(meta.oldUrl).toContain('/api/sessions/s1/resources/v1')
  })
})
