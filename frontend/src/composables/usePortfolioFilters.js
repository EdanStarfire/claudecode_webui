import { computed, inject, provide, ref } from 'vue'
import { QUERY_MAX } from '@/utils/portfolioFilter'

// Issue #2439 (Portfolio P6): the status filter and the search term. Instance state (created by
// PortfolioView, never module level), so leaving the page clears it; scope changes keep it; nothing
// is stored in the URL. P7 (#2440) adds a sibling view-options composable next to this one.
// Issue #2507: the custom-group filter (multi-select, keyed `cg:<project>:<group>` like the grouping rows)
// is the same kind of state: not persisted, cleared by `clear()`. Selected keys that are not offered
// any more (group deleted, other scope) are ignored, never silently zeroing the list.
export const PORTFOLIO_FILTERS = Symbol('portfolio-filters')

export function createPortfolioFilters(groupOptions = computed(() => []), globalOptions = computed(() => [])) {
  const status = ref(null)
  const query = ref('')
  // Match numbers reported by PortfolioRows (the panel shows them: the empty state may sit under it).
  const matches = ref({ shown: 0 })
  const selectedGroups = ref(new Set())
  const groups = computed(() => {
    const offered = new Set(groupOptions.value.map((o) => o.key))
    return new Set([...selectedGroups.value].filter((k) => offered.has(k)))
  })
  const groupLabels = computed(() => groupOptions.value.filter((o) => groups.value.has(o.key)).map((o) => o.label))
  // Issue #2553: the global group filter (`gg:` keys), same rules (OR within, AND across, stale keys ignored, not persisted).
  const selectedGlobal = ref(new Set())
  const globalGroups = computed(() => {
    const offered = new Set(globalOptions.value.map((o) => o.key))
    return new Set([...selectedGlobal.value].filter((k) => offered.has(k)))
  })
  const globalLabels = computed(() => globalOptions.value.filter((o) => globalGroups.value.has(o.key)).map((o) => o.label))
  const active = computed(() => !!status.value || query.value.trim() !== '' || groups.value.size > 0 || globalGroups.value.size > 0)
  /** Toggle: the same key clears; only one status at a time. null clears. */
  function setStatus(key) { status.value = key && status.value !== key ? key : null }
  function setQuery(v) { query.value = String(v ?? '').slice(0, QUERY_MAX) }
  function reportMatches(shown) { matches.value = { shown } }
  function toggleGroup(key) {
    const next = new Set(groups.value)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    selectedGroups.value = next
  }
  function clearGroups() { selectedGroups.value = new Set() }
  function toggleGlobalGroup(key) {
    const next = new Set(globalGroups.value)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    selectedGlobal.value = next
  }
  function clearGlobalGroups() { selectedGlobal.value = new Set() }
  function clear() { status.value = null; query.value = ''; selectedGroups.value = new Set(); selectedGlobal.value = new Set() }
  return {
    status, query, groups, groupOptions, groupLabels, globalGroups, globalOptions, globalLabels, active, matches,
    setStatus, setQuery, toggleGroup, clearGroups, toggleGlobalGroup, clearGlobalGroups, clear, reportMatches,
  }
}

// Inactive no-op default so a standalone PortfolioRows mount (and older tests) work unchanged.
const INACTIVE = Object.freeze({
  status: ref(null), query: ref(''), groups: computed(() => new Set()), groupOptions: computed(() => []), groupLabels: computed(() => []), globalGroups: computed(() => new Set()), globalOptions: computed(() => []), globalLabels: computed(() => []), active: computed(() => false), matches: ref({ shown: 0 }),
  setStatus() {}, setQuery() {}, toggleGroup() {}, clearGroups() {}, toggleGlobalGroup() {}, clearGlobalGroups() {}, clear() {}, reportMatches() {},
})

export function providePortfolioFilters(groupOptions, globalOptions) {
  const f = createPortfolioFilters(groupOptions, globalOptions)
  provide(PORTFOLIO_FILTERS, f)
  return f
}

export function usePortfolioFiltersInject() {
  return inject(PORTFOLIO_FILTERS, INACTIVE)
}
