import { computed, inject, provide, ref } from 'vue'
import { QUERY_MAX } from '@/utils/portfolioFilter'

// Issue #2439 (Portfolio P6): the status filter and the search term. Instance state (created by
// PortfolioView, never module level), so leaving the page clears it; scope changes keep it; nothing
// is stored in the URL. P7 (#2440) adds a sibling view-options composable next to this one.
// Issue #2553: the global group filter (multi-select, `gg:` keys like the grouping rows) is the same kind of state:
// not persisted, cleared by `clear()`. Selected keys that are not offered any more (group deleted, other scope)
// are ignored, never silently zeroing the list.
export const PORTFOLIO_FILTERS = Symbol('portfolio-filters')

// Issue #2716: the project is a filter too, but it lives in the address (`?project=`): `project` is `{ id, name, set(id|null) }`
// from the page (id `all` = none); `clear()` removes it with the others. It never flattens the list (no row predicate reads it).
const NO_PROJECT = { id: computed(() => 'all'), name: computed(() => ''), set() {} }

export function createPortfolioFilters(globalOptions = computed(() => []), project = NO_PROJECT) {
  const status = ref(null)
  const query = ref('')
  // Match numbers reported by PortfolioRows (the panel shows them: the empty state may sit under it).
  const matches = ref({ shown: 0 })
  // OR within, AND across, stale keys ignored, not persisted.
  const selectedGlobal = ref(new Set())
  const globalGroups = computed(() => {
    const offered = new Set(globalOptions.value.map((o) => o.key))
    return new Set([...selectedGlobal.value].filter((k) => offered.has(k)))
  })
  const globalLabels = computed(() => globalOptions.value.filter((o) => globalGroups.value.has(o.key)).map((o) => o.label))
  const projectId = computed(() => (project.id.value === 'all' ? null : project.id.value))
  const active = computed(() => !!projectId.value || !!status.value || query.value.trim() !== '' || globalGroups.value.size > 0)
  /** Toggle: the same key clears; only one status at a time. null clears. */
  function setStatus(key) { status.value = key && status.value !== key ? key : null }
  function setQuery(v) { query.value = String(v ?? '').slice(0, QUERY_MAX) }
  function reportMatches(shown) { matches.value = { shown } }
  function toggleGlobalGroup(key) {
    const next = new Set(globalGroups.value)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    selectedGlobal.value = next
  }
  function clearGlobalGroups() { selectedGlobal.value = new Set() }
  function clear() { project.set(null); status.value = null; query.value = ''; selectedGlobal.value = new Set() }
  return {
    project: { id: projectId, name: project.name, set: project.set },
    status, query, globalGroups, globalOptions, globalLabels, active, matches,
    setStatus, setQuery, toggleGlobalGroup, clearGlobalGroups, clear, reportMatches,
  }
}

// Inactive no-op default so a standalone PortfolioRows mount (and older tests) work unchanged.
const INACTIVE = Object.freeze({
  project: { id: computed(() => null), name: computed(() => ''), set() {} },
  status: ref(null), query: ref(''), globalGroups: computed(() => new Set()), globalOptions: computed(() => []), globalLabels: computed(() => []), active: computed(() => false), matches: ref({ shown: 0 }),
  setStatus() {}, setQuery() {}, toggleGlobalGroup() {}, clearGlobalGroups() {}, clear() {}, reportMatches() {},
})

export function providePortfolioFilters(globalOptions, project) {
  const f = createPortfolioFilters(globalOptions, project)
  provide(PORTFOLIO_FILTERS, f)
  return f
}

export function usePortfolioFiltersInject() {
  return inject(PORTFOLIO_FILTERS, INACTIVE)
}
