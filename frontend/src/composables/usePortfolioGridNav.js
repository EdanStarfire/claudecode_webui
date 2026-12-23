import { computed, inject, nextTick, provide, ref, watch } from 'vue'

// Issue #2487 (P14, PR-3): treegrid keyboard model over the row MODEL (`model.rows`), never the DOM, so a
// windowed grid (PR-2b) only has to mount the target row, by model index, before it focuses it.
// Contract for that: `focusRow(key)` is a no-op while the row is not in the DOM.
export const PORTFOLIO_GRID_NAV = Symbol('portfolioGridNav')

const isParent = (r) => !!r && (r.type === 'group' || !!r.hasChildren)
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))

/** Index of the nearest earlier row with a smaller depth (the parent in DFS order), or -1. */
export function parentIndex(rows, i) {
  const d = rows[i]?.depth ?? 0
  for (let j = i - 1; j >= 0; j--) if ((rows[j].depth ?? 0) < d) return j
  return -1
}

/** Roving key after the rows changed: the key itself, else the row now at its previous index, else the first. */
export function resolveActiveKey(rows, activeKey, lastIndex = 0) {
  if (!rows.length) return null
  if (activeKey != null && rows.some((r) => r.key === activeKey)) return activeKey
  return rows[clamp(lastIndex, 0, rows.length - 1)].key
}

/**
 * Pure key -> target table. Returns `{focus: key}`, `{toggle: key}` or null (not handled).
 * `pageSize` is the PageUp / PageDown step in rows.
 */
export function navTarget(rows, key, eventKey, { pageSize = 1 } = {}) {
  const i = rows.findIndex((r) => r.key === key)
  if (i < 0 || !rows.length) return null
  const row = rows[i]
  const at = (n) => ({ focus: rows[clamp(n, 0, rows.length - 1)].key })
  switch (eventKey) {
    case 'ArrowDown': return i + 1 < rows.length ? at(i + 1) : null
    case 'ArrowUp': return i > 0 ? at(i - 1) : null
    case 'Home': return at(0)
    case 'End': return at(rows.length - 1)
    case 'PageDown': return at(i + Math.max(1, pageSize))
    case 'PageUp': return at(i - Math.max(1, pageSize))
    case 'ArrowRight':
      if (!isParent(row)) return null
      if (!row.expanded) return { toggle: row.key }
      return rows[i + 1] && (rows[i + 1].depth ?? 0) > (row.depth ?? 0) ? { focus: rows[i + 1].key } : null
    case 'ArrowLeft': {
      if (isParent(row) && row.expanded) return { toggle: row.key }
      const p = parentIndex(rows, i)
      return p >= 0 ? { focus: rows[p].key } : null
    }
    default: return null
  }
}

/** Inert default for standalone row mounts: every row is its own tab stop, exactly as before PR-3. */
const INERT = {
  activeKey: ref(null),
  isActive: () => true,
  rowIndex: () => null,
}

export function usePortfolioGridNavInject() {
  return inject(PORTFOLIO_GRID_NAV, INERT)
}

/**
 * @param {{rows: () => Array, grid: import('vue').Ref<HTMLElement|null>, toggle: (key: string) => void,
 *   pageSize: () => number}} opts
 */
export function createPortfolioGridNav({ rows, grid, toggle, pageSize }) {
  const activeKey = ref(null)
  let lastIndex = 0
  const indexMap = computed(() => new Map(rows().map((r, i) => [r.key, i])))
  const indexOf = (key) => indexMap.value.get(key) ?? -1
  const rowEl = (key) => {
    const el = grid.value
    if (!el || key == null) return null
    for (const n of el.querySelectorAll('[data-pf-row]')) if (n.getAttribute('data-pf-key') === key) return n
    return null
  }
  const focusInsideRow = () => {
    const a = typeof document === 'undefined' ? null : document.activeElement
    return !!a && !!grid.value?.contains(a) && !!a.closest?.('[data-pf-row]')
  }

  // The effective key is what the rows render: never null while rows exist, never a key that is gone.
  const effectiveKey = computed(() => resolveActiveKey(rows(), activeKey.value, lastIndex))
  watch(rows, (list) => {
    const i = list.findIndex((r) => r.key === activeKey.value)
    if (i >= 0) { lastIndex = i; return }
    const next = resolveActiveKey(list, null, lastIndex)
    const hadFocus = activeKey.value != null && focusInsideRow()
    activeKey.value = next
    // Never steals focus: it follows only when it was inside the row that went away.
    if (hadFocus && next != null) nextTick(() => focusRow(next))
  }, { flush: 'pre', immediate: true })

  function setActive(key) {
    const i = indexOf(key)
    if (i < 0) return
    activeKey.value = key
    lastIndex = i
  }
  function focusRow(key) {
    const el = rowEl(key)
    if (!el) return false
    setActive(key)
    // roving tabindex first: the row is focusable even before the next render
    el.setAttribute('tabindex', '0')
    el.focus()
    el.scrollIntoView?.({ block: 'nearest' })
    return true
  }

  function onKeydown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const el = e.target?.closest?.('[data-pf-row]')
    if (!el || e.target !== el) return
    const key = el.getAttribute('data-pf-key')
    const t = navTarget(rows(), key, e.key, { pageSize: pageSize() })
    if (!t) return
    e.preventDefault()
    if (t.toggle !== undefined) toggle(t.toggle)
    else focusRow(t.focus)
  }
  // Focus (click, Tab, programmatic restore) inside a row makes that row the roving stop.
  function onFocusin(e) {
    const el = e.target?.closest?.('[data-pf-row]')
    const key = el?.getAttribute('data-pf-key')
    if (key != null && key !== activeKey.value) setActive(key)
  }

  const api = {
    activeKey: effectiveKey,
    isActive: (key) => effectiveKey.value === key,
    // aria-rowindex: the header is row 1, rows start at 2
    rowIndex: (key) => { const i = indexOf(key); return i < 0 ? null : i + 2 },
    rowCount: computed(() => rows().length + 1),
    onKeydown, onFocusin, focusRow,
  }
  provide(PORTFOLIO_GRID_NAV, api)
  return api
}
