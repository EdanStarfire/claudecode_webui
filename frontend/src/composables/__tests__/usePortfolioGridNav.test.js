import { describe, it, expect } from 'vitest'
import { navTarget, parentIndex, resolveActiveKey } from '@/composables/usePortfolioGridNav'

const G = (key, expanded = true, extra = {}) => ({ type: 'group', key, depth: 0, expanded, ...extra })
const S = (key, depth = 1, extra = {}) => ({ type: 'session', key, depth, hasChildren: false, expanded: false, ...extra })

// g1 (open) > a (open parent) > a1, a2 ; b ; g2 (collapsed)
const rows = [
  G('g1'), S('a', 1, { hasChildren: true, expanded: true }), S('a1', 2), S('a2', 2), S('b', 1), G('g2', false),
]
const t = (key, k, o) => navTarget(rows, key, k, o)

describe('navTarget', () => {
  it('moves by model order', () => {
    expect(t('g1', 'ArrowDown')).toEqual({ focus: 'a' })
    expect(t('a2', 'ArrowDown')).toEqual({ focus: 'b' })
    expect(t('b', 'ArrowUp')).toEqual({ focus: 'a2' })
    expect(t('g1', 'ArrowUp')).toBeNull()
    expect(t('g2', 'ArrowDown')).toBeNull()
  })
  it('Home / End', () => {
    expect(t('b', 'Home')).toEqual({ focus: 'g1' })
    expect(t('b', 'End')).toEqual({ focus: 'g2' })
  })
  it('PageUp / PageDown clamp to the ends and move at least one row', () => {
    expect(t('g1', 'PageDown', { pageSize: 3 })).toEqual({ focus: 'a2' })
    expect(t('g1', 'PageDown', { pageSize: 99 })).toEqual({ focus: 'g2' })
    expect(t('b', 'PageUp', { pageSize: 99 })).toEqual({ focus: 'g1' })
    expect(t('b', 'PageUp', { pageSize: 0 })).toEqual({ focus: 'a2' })
  })
  it('ArrowRight: collapsed parent expands, expanded parent focuses its first child, leaf does nothing', () => {
    expect(t('g2', 'ArrowRight')).toEqual({ toggle: 'g2' })
    expect(t('a', 'ArrowRight')).toEqual({ focus: 'a1' })
    expect(t('b', 'ArrowRight')).toBeNull()
  })
  it('ArrowRight on an expanded parent without a visible child does nothing', () => {
    const r = [G('g'), S('x', 1)]
    expect(navTarget(r, 'g', 'ArrowRight')).toEqual({ focus: 'x' })
    expect(navTarget([G('g')], 'g', 'ArrowRight')).toBeNull()
  })
  it('ArrowLeft: expanded parent collapses, else the parent row, groups have none', () => {
    expect(t('a', 'ArrowLeft')).toEqual({ toggle: 'a' })
    expect(t('a1', 'ArrowLeft')).toEqual({ focus: 'a' })
    expect(t('b', 'ArrowLeft')).toEqual({ focus: 'g1' })
    expect(t('g2', 'ArrowLeft')).toBeNull()
    expect(t('g1', 'ArrowLeft')).toEqual({ toggle: 'g1' })
  })
  it('flat rows without groups have no parent', () => {
    const r = [S('x'), S('y')]
    expect(navTarget(r, 'y', 'ArrowLeft')).toBeNull()
    expect(parentIndex(r, 1)).toBe(-1)
  })
  it('ignores other keys, unknown keys, one row and empty', () => {
    expect(t('a', 'x')).toBeNull()
    expect(t('nope', 'ArrowDown')).toBeNull()
    expect(navTarget([S('only')], 'only', 'ArrowDown')).toBeNull()
    expect(navTarget([S('only')], 'only', 'End')).toEqual({ focus: 'only' })
    expect(navTarget([], 'a', 'Home')).toBeNull()
  })
})

describe('resolveActiveKey', () => {
  it('keeps a surviving key, falls back to the row at the previous index, else the first', () => {
    expect(resolveActiveKey(rows, 'b', 0)).toBe('b')
    expect(resolveActiveKey(rows, 'gone', 2)).toBe('a1')
    expect(resolveActiveKey(rows, 'gone', 99)).toBe('g2')
    expect(resolveActiveKey(rows, null, 0)).toBe('g1')
    expect(resolveActiveKey([], 'x', 3)).toBeNull()
  })
})
