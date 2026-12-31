import { computed, inject, onBeforeUnmount, provide, ref } from 'vue'
import { PHONE_QUERY, parseStoredWidth } from '@/utils/portfolioColumns'
import { DEFAULT_GROUPING, GROUPINGS, GROUPING_KEYS, isHierarchical } from '@/utils/portfolioGrouping'
import { DEFAULT_SORT, DEFAULT_SORT_DIR, SORT_DIRS, SORT_KEYS } from '@/utils/portfolioSort'

// Issue #2440 (Portfolio P7): grouping, sort (+ direction, #2506) and density. Owned by the Portfolio (nothing here touches
// the overview's `agentSort*`), per browser (module-level refs, plain-string localStorage keys). A
// missing, invalid or unreadable value silently falls back to the default; blocked storage never throws.
export const PORTFOLIO_VIEW_OPTIONS = Symbol('portfolio-view-options')
export const STORAGE_KEYS = Object.freeze({
  grouping: 'webui-portfolio-group',
  sort: 'webui-portfolio-sort',
  sortDir: 'webui-portfolio-sort-dir',
  density: 'webui-portfolio-density',
})
const DENSITIES = ['normal', 'compact']
// Issue #2470: per device class Session column width (plain integer strings; invalid = default).
export const NAME_W_KEYS = Object.freeze({
  desktop: 'webui-portfolio-name-w-desktop',
  phone: 'webui-portfolio-name-w-phone',
})
const ALLOWED = { grouping: GROUPING_KEYS, sort: SORT_KEYS, sortDir: SORT_DIRS, density: DENSITIES }
const DEFAULTS = { grouping: DEFAULT_GROUPING, sort: DEFAULT_SORT, sortDir: DEFAULT_SORT_DIR, density: 'normal' }

function read(name) {
  try {
    const v = window.localStorage.getItem(STORAGE_KEYS[name])
    if (ALLOWED[name].includes(v)) return v
    if (v !== null) window.localStorage.removeItem(STORAGE_KEYS[name]) // e.g. the retired 'custom' grouping
    return DEFAULTS[name]
  } catch { return DEFAULTS[name] }
}
function write(name, value) {
  try { window.localStorage.setItem(STORAGE_KEYS[name], value) } catch { /* blocked or full: keep the in-memory value */ }
}

function readWidth(cls) {
  try { return parseStoredWidth(window.localStorage.getItem(NAME_W_KEYS[cls])) } catch { return null }
}
function writeWidth(cls, px) {
  try {
    if (px === null) window.localStorage.removeItem(NAME_W_KEYS[cls])
    else window.localStorage.setItem(NAME_W_KEYS[cls], String(px))
  } catch { /* blocked or full: keep the in-memory value */ }
}
const nameWDesktop = ref(readWidth('desktop'))
const nameWPhone = ref(readWidth('phone'))

const grouping = ref(read('grouping'))
const sort = ref(read('sort'))
const sortDir = ref(read('sortDir'))
const density = ref(read('density'))

const state = { grouping, sort, sortDir, density }
function set(name, value) {
  if (!ALLOWED[name].includes(value)) return false
  state[name].value = value
  write(name, value)
  return true
}

export const GROUPING_SUMMARY = Object.fromEntries(GROUPINGS.map((g) => [g.key, g.summary]))

// Device class: same breakpoint as the CSS (matchMedia-less environments are desktop). One module-level
// listener would leak, so each consumer registers its own and removes it on unmount.
function usePhoneClass() {
  const phone = ref(false)
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return phone
  const mql = window.matchMedia(PHONE_QUERY)
  phone.value = !!mql.matches
  const onChange = (e) => { phone.value = !!e.matches }
  mql.addEventListener?.('change', onChange)
  onBeforeUnmount?.(() => mql.removeEventListener?.('change', onChange))
  return phone
}
/** Width state for the current device class; call inside a component setup. */
function useNameWidth() {
  const phone = usePhoneClass()
  const nameWidth = computed(() => (phone.value ? nameWPhone.value : nameWDesktop.value))
  const cell = () => (phone.value ? nameWPhone : nameWDesktop)
  return {
    phone, nameWidth,
    setNameWidth: (px) => {
      if (!Number.isInteger(px)) return false
      cell().value = px
      writeWidth(phone.value ? 'phone' : 'desktop', px)
      return true
    },
    resetNameWidth: () => { cell().value = null; writeWidth(phone.value ? 'phone' : 'desktop', null) },
  }
}

const options = {
  grouping, sort, sortDir, density, useNameWidth,
  sortReversed: computed(() => sortDir.value === 'reverse'),
  groupingLabel: computed(() => GROUPING_SUMMARY[grouping.value]),
  hierarchical: computed(() => isHierarchical(grouping.value)),
  setGrouping: (v) => set('grouping', v),
  setSort: (v) => set('sort', v),
  setSortDir: (v) => set('sortDir', v),
  setDensity: (v) => set('density', v),
}

/** Test hook: re-read storage (module state outlives a test). */
export function __resetPortfolioViewOptions() {
  for (const n of Object.keys(state)) state[n].value = read(n)
  nameWDesktop.value = readWidth('desktop')
  nameWPhone.value = readWidth('phone')
}

// Shipped defaults and no-op setters: a standalone PortfolioRows mount (and older tests) work unchanged.
const FALLBACK = Object.freeze({
  grouping: ref(DEFAULTS.grouping), sort: ref(DEFAULTS.sort), sortDir: ref(DEFAULTS.sortDir), sortReversed: computed(() => false), density: ref(DEFAULTS.density),
  groupingLabel: computed(() => GROUPING_SUMMARY[DEFAULTS.grouping]), hierarchical: computed(() => true),
  setGrouping: () => false, setSort: () => false, setSortDir: () => false, setDensity: () => false,
  useNameWidth,
})

export function providePortfolioViewOptions() {
  provide(PORTFOLIO_VIEW_OPTIONS, options)
  return options
}

export function usePortfolioViewOptionsInject() {
  return inject(PORTFOLIO_VIEW_OPTIONS, FALLBACK)
}
