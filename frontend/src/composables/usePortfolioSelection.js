import { computed, inject, provide, reactive, ref, shallowRef, watch } from 'vue'
import { ESC_PRIORITY } from '@/composables/usePortfolioEsc'
import { applicable, pruneIds, rangeBetween, sessionIdOfKey, subtreeIds, triState, visibleSessionIds } from '@/utils/portfolioSelection'

// Portfolio selection context (issue #2429 hooks, #2458 P9). Created once per page by PortfolioView
// (instance state: leaving the page clears it; it never touches uiStore.selectedSessionIds, the
// overview's own set) and provided to the rows, groups, header and bar. With no provider the default is
// inert, so standalone row mounts keep working.
//
// Semantics (owner decisions D1-D6, frontend/CLAUDE.md): in select mode a row click toggles; counts and
// batch actions act on `selected AND shown`; selected sessions hidden by a filter stay selected and are
// reported separately; group / header / Select all include sessions inside collapsed groups and parents;
// a range covers the rows on screen.
export const PORTFOLIO_SELECTION = Symbol('portfolio-selection')
const INERT = Object.freeze({
  active: false, count: 0, isSelected: () => false, stateOf: () => 'none',
})

/**
 * @param {object} deps
 * @param {(id: string) => object|undefined} deps.sessionOf
 * @param {(id: string) => boolean} [deps.isUnread]
 * @param {() => Iterable<string>} [deps.liveIds] session ids of the page scope (filters do not apply):
 *   selected ids outside it are pruned silently (deleted, left the scope)
 */
export function createPortfolioSelection({ sessionOf, isUnread = () => false, liveIds = null } = {}) {
  const active = ref(false)
  const ids = shallowRef(new Set())
  const anchor = ref(null)
  // PortfolioRows registers a function returning {rows, shownIds, projectOf, expandedRows()} (shallowRef:
  // the bar reads the model through it reactively).
  const provider = shallowRef(null)
  const model = computed(() => provider.value?.() ?? { rows: [], shownIds: [], projectOf: new Map() })

  const shownSet = computed(() => new Set(model.value.shownIds))
  const selectedShown = computed(() => [...ids.value].filter((id) => shownSet.value.has(id)))
  const count = computed(() => ids.value.size)
  const shownCount = computed(() => selectedShown.value.length)
  const hiddenCount = computed(() => ids.value.size - selectedShown.value.length)
  const info = computed(() => applicable(selectedShown.value, sessionOf, {
    isUnread, projectOf: (id) => model.value.projectOf.get(id),
  }))

  const set = (next) => { ids.value = next }
  const add = (list) => {
    if (!list.length) return
    const next = new Set(ids.value)
    for (const id of list) next.add(id)
    if (next.size !== ids.value.size) set(next)
  }
  const remove = (list) => {
    const next = new Set(ids.value)
    for (const id of list) next.delete(id)
    if (next.size !== ids.value.size) set(next)
  }

  // ids a group row / the header stands for: every SHOWN member, collapsed ones included (D6)
  function itemsOf(key) {
    if (key === 'header') return model.value.shownIds
    const row = model.value.rows.find((r) => r.type === 'group' && r.key === key)
    return row ? row.items.map((it) => it.id) : null
  }
  /** 'none' | 'some' | 'all' for a group row key or 'header' (derived, never stored). */
  function stateOf(key) { return triState(itemsOf(key) ?? [], ids.value) }
  function isSelected(key) {
    if (key === 'header' || (typeof key === 'string' && /^(p|st|cg):/.test(key))) return stateOf(key) === 'all'
    return ids.value.has(sessionIdOfKey(key))
  }

  function toggle(id, { range = false } = {}) {
    if (range && anchor.value && anchor.value !== id) {
      add(rangeBetween(visibleSessionIds(model.value.rows), anchor.value, id))
    } else if (ids.value.has(id) && !range) remove([id])
    else add([id])
    anchor.value = id
  }
  function toggleGroup(key) {
    const list = itemsOf(key) ?? []
    if (triState(list, ids.value) === 'all') remove(list)
    else add(list)
  }
  /** Enter select mode; `list` is ADDED to the selection (Select never toggles off). */
  function enter(list = []) {
    active.value = true
    add(list)
    // entering from one row makes it the range anchor (the first shift click then spans from it)
    if (list.length === 1) anchor.value = list[0]
  }
  function done() { active.value = false; set(new Set()); anchor.value = null }
  function clear() { set(new Set()); anchor.value = null }
  function selectMany(list) { add(list) }
  function selectAllShown() { add(model.value.shownIds) }
  /** Drop the selected sessions the current filter / search hides. */
  function clearHidden() { set(new Set(selectedShown.value)) }
  /** The session plus its descendants (collapsed ones included, only shown ones under a filter). */
  function subtreeOf(id) { return subtreeIds(model.value.expandedRows?.() ?? [], id) }
  function setModelProvider(fn) { provider.value = fn }

  if (liveIds) {
    watch(() => new Set(liveIds()), (live) => {
      const next = pruneIds(ids.value, live)
      if (next !== ids.value) set(next)
      if (anchor.value && !live.has(anchor.value)) anchor.value = null
    })
  }

  // reactive(): templates and callers read plain values (`selection.active`), refs are unwrapped
  return reactive({
    active, ids, anchor, count, shownCount, hiddenCount, selectedShown, info,
    isSelected, stateOf, toggle, toggleGroup, enter, done, clear, selectMany, selectAllShown, clearHidden,
    subtreeOf, setModelProvider, model,
  })
}

/** Provide a controller (PortfolioView) and register its Esc layer (`select`, lowest priority). */
// `esc` = the registry PortfolioView just provided (a component cannot inject what it provides itself).
export function providePortfolioSelection(ctx = INERT, { confirmClosed = () => true, esc = null } = {}) {
  provide(PORTFOLIO_SELECTION, ctx)
  if (ctx !== INERT && esc) {
    esc.register({
      id: 'select', priority: ESC_PRIORITY.select,
      isOpen: () => ctx.active && confirmClosed(), close: () => ctx.done(),
    })
  }
  return ctx
}

export function usePortfolioSelection() {
  return inject(PORTFOLIO_SELECTION, INERT)
}

// A click on (or inside) an interactive child never opens the session (D7); P8/P9 controls opt in
// with data-pf-no-open.
const INTERACTIVE = 'button, a, input, select, textarea, [role="checkbox"], [role="menuitem"], [data-pf-no-open]'
export function isInteractiveClick(event) {
  const t = event?.target
  return !!(t && typeof t.closest === 'function' && t.closest(INTERACTIVE))
}
