import { inject, provide, ref } from 'vue'
import { GROUPING_KEYS } from '@/utils/portfolioGrouping'
import { readCollapse, writeCollapse } from '@/utils/portfolioPersist'

// Collapse state (issue #2429, reworked by #2440): one key set per grouping (so switching groupings keeps
// each state). Issue #2462: persisted per browser (`webui-portfolio-collapse`), so it survives leaving the page
// and reloads; ids that no longer exist are pruned once the app data has loaded (`prune`).
// Keys: `p:` / `st:` / `cg:` group keys, `s:` session keys (hierarchy only).
export const PORTFOLIO_COLLAPSE = Symbol('portfolio-collapse')

export function createPortfolioCollapse() {
  const sets = ref(readCollapse())
  const keyOf = (grouping) => (GROUPING_KEYS.includes(grouping) ? grouping : 'project')
  const collapsedFor = (grouping) => sets.value[keyOf(grouping)]
  function replace(grouping, next) {
    sets.value = { ...sets.value, [keyOf(grouping)]: next }
    writeCollapse(sets.value)
  }
  function toggle(grouping, key) {
    const next = new Set(collapsedFor(grouping))
    if (next.has(key)) next.delete(key)
    else next.add(key)
    replace(grouping, next)
  }
  // PortfolioRows registers a function returning the FULLY EXPANDED row model (keys come from the model,
  // never the DOM), so Collapse all also reaches parents inside collapsed groups.
  let rowsProvider = null
  function setRowsProvider(fn) { rowsProvider = fn }
  /** Collapse every group row, plus every session with children when the model is hierarchical. */
  function collapseAll(grouping, rows = rowsProvider?.() ?? []) {
    const next = new Set(collapsedFor(grouping))
    for (const r of rows) {
      if (r.type === 'group' || (r.type === 'session' && r.hasChildren)) next.add(r.key)
    }
    replace(grouping, next)
  }
  function expandAll(grouping) { replace(grouping, new Set()) }
  /** Drop keys for which `exists(key)` is false (all groupings); writes only when something was removed. */
  function prune(exists) {
    let changed = false
    const next = {}
    for (const g of GROUPING_KEYS) {
      const kept = [...sets.value[g]].filter((k) => exists(k))
      if (kept.length !== sets.value[g].size) changed = true
      next[g] = new Set(kept)
    }
    if (!changed) return
    sets.value = next
    writeCollapse(next)
  }
  return { sets, collapsedFor, toggle, collapseAll, expandAll, setRowsProvider, prune }
}

export function providePortfolioCollapse() {
  const c = createPortfolioCollapse()
  provide(PORTFOLIO_COLLAPSE, c)
  return c
}

/** Injected instance, else a private one for a standalone mount (state lives with that component). */
export function usePortfolioCollapse() {
  return inject(PORTFOLIO_COLLAPSE, null) ?? createPortfolioCollapse()
}
