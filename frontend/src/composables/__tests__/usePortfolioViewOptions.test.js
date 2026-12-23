import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { __resetPortfolioViewOptions, STORAGE_KEYS, usePortfolioViewOptionsInject, providePortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { createPortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { useUIStore } from '@/stores/ui'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'

// Issue #2440 (P7): persistence (silent fallback), independence from the overview sort, collapse sets.
function options() {
  let o
  mount(defineComponent({ setup() { o = providePortfolioViewOptions(); return () => h('div') } }))
  return o
}
let errorSpy
beforeEach(() => { localStorage.clear(); __resetPortfolioViewOptions(); errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore(); vi.restoreAllMocks(); localStorage.clear(); __resetPortfolioViewOptions() })

describe('view options persistence', () => {
  it('defaults: project / created / normal', () => {
    const o = options()
    expect([o.grouping.value, o.sort.value, o.density.value]).toEqual(['project', 'created', 'normal'])
    expect(o.groupingLabel.value).toBe('by project')
  })
  it('setters persist plain strings and reject unknown values; valid values are restored', () => {
    const o = options()
    expect(o.setGrouping('status')).toBe(true)
    expect(o.setSort('quiet')).toBe(true)
    expect(o.setDensity('compact')).toBe(true)
    expect(o.setGrouping('bogus')).toBe(false)
    expect(o.setSort('')).toBe(false)
    expect(localStorage.getItem(STORAGE_KEYS.grouping)).toBe('status')
    expect(localStorage.getItem(STORAGE_KEYS.sort)).toBe('quiet')
    expect(localStorage.getItem(STORAGE_KEYS.density)).toBe('compact')
    __resetPortfolioViewOptions()
    expect([o.grouping.value, o.sort.value, o.density.value, o.groupingLabel.value, o.hierarchical.value]).toEqual(['status', 'quiet', 'compact', 'by status', false])
  })
  it('sort direction (#2506): default, persisted plain string, restored, rejects unknown, bad stored value falls back', () => {
    const o = options()
    expect([o.sortDir.value, o.sortReversed.value]).toEqual(['default', false])
    expect(o.setSortDir('reverse')).toBe(true)
    expect(o.setSortDir('desc')).toBe(false)
    expect(localStorage.getItem(STORAGE_KEYS.sortDir)).toBe('reverse')
    expect(STORAGE_KEYS.sortDir).toBe('webui-portfolio-sort-dir')
    __resetPortfolioViewOptions()
    expect(o.sortReversed.value).toBe(true)
    localStorage.setItem(STORAGE_KEYS.sortDir, 'REVERSE')
    __resetPortfolioViewOptions()
    expect(o.sortDir.value).toBe('default')
  })
  it.each(['nope', '', '"status"', '{"a":1}', 'STATUS'])('invalid stored value %j falls back silently', (v) => {
    for (const k of Object.values(STORAGE_KEYS)) localStorage.setItem(k, v)
    __resetPortfolioViewOptions()
    const o = options()
    expect([o.grouping.value, o.sort.value, o.density.value]).toEqual(['project', 'created', 'normal'])
  })
  it('blocked storage: getItem and setItem throwing never throw or log', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    __resetPortfolioViewOptions()
    const o = options()
    expect(o.grouping.value).toBe('project')
    expect(() => o.setSort('name')).not.toThrow()
    expect(o.sort.value).toBe('name')
  })
  it('standalone inject falls back to the defaults with inert setters', () => {
    let o
    mount(defineComponent({ setup() { o = usePortfolioViewOptionsInject(); return () => h('div') } }))
    expect(o.grouping.value).toBe('project')
    expect(o.setGrouping('none')).toBe(false)
    expect(o.grouping.value).toBe('project')
  })
  it('independence (AC12): the Portfolio sort and the overview sort never touch each other', () => {
    setActivePinia(createPinia())
    const ui = useUIStore()
    const o = options()
    const before = { s: ui.agentSort, d: ui.agentSortDirection, k: localStorage.getItem('webui-agent-sort') }
    o.setSort('quiet')
    expect({ s: ui.agentSort, d: ui.agentSortDirection, k: localStorage.getItem('webui-agent-sort') }).toEqual(before)
    const keysBefore = Object.keys(localStorage).sort()
    ui.setAgentSort?.('alpha')
    expect(o.sort.value).toBe('quiet')
    expect(localStorage.getItem(STORAGE_KEYS.sort)).toBe('quiet')
    expect(Object.keys(localStorage).filter((k) => k.startsWith('webui-portfolio'))).toEqual(keysBefore.filter((k) => k.startsWith('webui-portfolio')))
  })
})

describe('collapse sets', () => {
  const rows = [
    { type: 'group', key: 'p:a' }, { type: 'session', key: 's:lead', hasChildren: true }, { type: 'session', key: 's:kid', hasChildren: false },
    { type: 'group', key: 'p:b' },
  ]
  it('state is kept per grouping when switching A -> B -> A', () => {
    const c = createPortfolioCollapse()
    c.toggle('project', 'p:a')
    c.toggle('status', 'st:idle')
    expect([...c.collapsedFor('project')]).toEqual(['p:a'])
    expect([...c.collapsedFor('status')]).toEqual(['st:idle'])
    expect([...c.collapsedFor('custom')]).toEqual([])
  })
  it('collapse all: groups plus parents (hierarchy); groups only in a flat model; expand all clears', () => {
    const c = createPortfolioCollapse()
    c.collapseAll('project', rows)
    expect([...c.collapsedFor('project')].sort()).toEqual(['p:a', 'p:b', 's:lead'])
    c.expandAll('project')
    expect(c.collapsedFor('project').size).toBe(0)
    c.collapseAll('status', rows.map((r) => ({ ...r, hasChildren: false })))
    expect([...c.collapsedFor('status')].sort()).toEqual(['p:a', 'p:b'])
    c.setRowsProvider(() => rows)
    c.collapseAll('none')
    expect(c.collapsedFor('none').has('s:lead')).toBe(true)
  })
})

// Issue #2470: Session column width, one key per device class.
describe('Session column width (issue #2470)', () => {
  let mq
  function stubMatchMedia(matches) {
    const listeners = new Set()
    mq = { matches, addEventListener: (_t, f) => listeners.add(f), removeEventListener: (_t, f) => listeners.delete(f), fire(m) { this.matches = m; listeners.forEach((f) => f({ matches: m })) }, listeners }
    window.matchMedia = vi.fn(() => mq)
  }
  function width() {
    let w
    const wrapper = mount(defineComponent({ setup() { const o = providePortfolioViewOptions(); w = o.useNameWidth(); return () => h('div') } }))
    return { w, wrapper }
  }
  afterEach(() => { delete window.matchMedia })

  it('has no stored value by default and persists per device class under separate keys', () => {
    stubMatchMedia(false)
    const { w } = width()
    expect(w.nameWidth.value).toBeNull()
    w.setNameWidth(400)
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBe('400')
    expect(localStorage.getItem('webui-portfolio-name-w-phone')).toBeNull()
    mq.fire(true)
    expect(w.phone.value).toBe(true)
    expect(w.nameWidth.value).toBeNull()
    w.setNameWidth(190)
    expect(localStorage.getItem('webui-portfolio-name-w-phone')).toBe('190')
    mq.fire(false)
    expect(w.nameWidth.value).toBe(400)
  })
  it.each(['abc', '-5', '99999', '1e3', ''])('ignores a stored %j', (raw) => {
    localStorage.setItem('webui-portfolio-name-w-desktop', raw)
    __resetPortfolioViewOptions()
    stubMatchMedia(false)
    expect(width().w.nameWidth.value).toBeNull()
  })
  it('reset removes the key; blocked storage never throws', () => {
    stubMatchMedia(false)
    const { w } = width()
    w.setNameWidth(300)
    w.resetNameWidth()
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBeNull()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    expect(() => w.setNameWidth(310)).not.toThrow()
    expect(w.nameWidth.value).toBe(310)
  })
  it('is desktop without matchMedia and removes its listener on unmount', () => {
    delete window.matchMedia
    expect(width().w.phone.value).toBe(false)
    stubMatchMedia(false)
    const { wrapper } = width()
    expect(mq.listeners.size).toBe(1)
    wrapper.unmount()
    expect(mq.listeners.size).toBe(0)
  })
})
