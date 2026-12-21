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
