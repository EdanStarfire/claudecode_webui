import { computed, inject, provide, ref } from 'vue'
import { DEFAULT_GROUPING, GROUPINGS, GROUPING_KEYS, isHierarchical } from '@/utils/portfolioGrouping'
import { DEFAULT_SORT, SORT_KEYS } from '@/utils/portfolioSort'

// Issue #2440 (Portfolio P7): grouping, sort and density. Owned by the Portfolio (nothing here touches
// the overview's `agentSort*`), per browser (module-level refs, plain-string localStorage keys). A
// missing, invalid or unreadable value silently falls back to the default; blocked storage never throws.
export const PORTFOLIO_VIEW_OPTIONS = Symbol('portfolio-view-options')
export const STORAGE_KEYS = Object.freeze({
  grouping: 'webui-portfolio-group',
  sort: 'webui-portfolio-sort',
  density: 'webui-portfolio-density',
})
const DENSITIES = ['normal', 'compact']
const ALLOWED = { grouping: GROUPING_KEYS, sort: SORT_KEYS, density: DENSITIES }
const DEFAULTS = { grouping: DEFAULT_GROUPING, sort: DEFAULT_SORT, density: 'normal' }

function read(name) {
  try {
    const v = window.localStorage.getItem(STORAGE_KEYS[name])
    return ALLOWED[name].includes(v) ? v : DEFAULTS[name]
  } catch { return DEFAULTS[name] }
}
function write(name, value) {
  try { window.localStorage.setItem(STORAGE_KEYS[name], value) } catch { /* blocked or full: keep the in-memory value */ }
}

const grouping = ref(read('grouping'))
const sort = ref(read('sort'))
const density = ref(read('density'))

const state = { grouping, sort, density }
function set(name, value) {
  if (!ALLOWED[name].includes(value)) return false
  state[name].value = value
  write(name, value)
  return true
}

export const GROUPING_SUMMARY = Object.fromEntries(GROUPINGS.map((g) => [g.key, g.summary]))

const options = {
  grouping, sort, density,
  groupingLabel: computed(() => GROUPING_SUMMARY[grouping.value]),
  hierarchical: computed(() => isHierarchical(grouping.value)),
  setGrouping: (v) => set('grouping', v),
  setSort: (v) => set('sort', v),
  setDensity: (v) => set('density', v),
}

/** Test hook: re-read storage (module state outlives a test). */
export function __resetPortfolioViewOptions() {
  for (const n of Object.keys(state)) state[n].value = read(n)
}

// Shipped defaults and no-op setters: a standalone PortfolioRows mount (and older tests) work unchanged.
const FALLBACK = Object.freeze({
  grouping: ref(DEFAULTS.grouping), sort: ref(DEFAULTS.sort), density: ref(DEFAULTS.density),
  groupingLabel: computed(() => GROUPING_SUMMARY[DEFAULTS.grouping]), hierarchical: computed(() => true),
  setGrouping: () => false, setSort: () => false, setDensity: () => false,
})

export function providePortfolioViewOptions() {
  provide(PORTFOLIO_VIEW_OPTIONS, options)
  return options
}

export function usePortfolioViewOptionsInject() {
  return inject(PORTFOLIO_VIEW_OPTIONS, FALLBACK)
}
