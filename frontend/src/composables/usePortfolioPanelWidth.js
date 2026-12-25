import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  PANEL_PHONE_QUERY, clampPanelWidth, panelWidthBounds, parseStoredFraction, toFraction,
} from '@/utils/portfolioPanelWidth'

// Issue #2535: the width of the Portfolio turn panel, shared by everything that shows it (the fly-in today, the
// split view of #2538 later): one module-level state, one persisted value, one CSS variable
// (`--pf-panel-w`, see `panelStyle`). The stored value is a fraction of the viewport (plain string, invalid or
// unreadable = default), clamped at USE so a window or monitor change self-heals without rewriting it; a live
// drag width is held here until the commit persists it. Phones (<= 600 px) have no width: the panel is full width.
export const PANEL_W_KEY = 'webui-portfolio-panel-w'

function readStored() {
  try { return parseStoredFraction(window.localStorage.getItem(PANEL_W_KEY)) } catch { return null }
}
function writeStored(f) {
  try {
    if (f === null) window.localStorage.removeItem(PANEL_W_KEY)
    else window.localStorage.setItem(PANEL_W_KEY, String(f))
  } catch { /* blocked or full: keep the in-memory value */ }
}
const viewportNow = () => (typeof window === 'undefined' ? 1280 : document.documentElement.clientWidth || window.innerWidth || 1280)

const fraction = ref(readStored())
const live = ref(null)
const resizing = ref(false)
const vw = ref(viewportNow())
const phone = ref(false)
// issue #2538: px the timeline must keep free (split view); written by usePortfolioPanelMode, 0 otherwise
const reserve = ref(0)
// issue #2538: with no stored width the split view opens at the lower bound (about 1/3), the fly-in at 760 px; written by usePortfolioPanelMode
const defaultLow = ref(false)
let users = 0
let mql = null
const onWin = () => { vw.value = viewportNow() }
const onMql = (e) => { phone.value = !!e.matches }

function attach() {
  if (users++ > 0 || typeof window === 'undefined') return
  onWin()
  window.addEventListener('resize', onWin)
  if (typeof window.matchMedia === 'function') {
    mql = window.matchMedia(PANEL_PHONE_QUERY)
    phone.value = !!mql.matches
    mql.addEventListener?.('change', onMql)
  }
}
function detach() {
  if (--users > 0) return
  users = 0
  window.removeEventListener('resize', onWin)
  mql?.removeEventListener?.('change', onMql)
  mql = null
}

const bounds = computed(() => panelWidthBounds(vw.value, reserve.value))
const stored = computed(() => (fraction.value === null ? null : clampPanelWidth(fraction.value * vw.value, vw.value, reserve.value)))
/** px in effect (live drag, else the clamped stored width, else the clamped default); null on a phone. */
const width = computed(() => (phone.value ? null : live.value ?? stored.value ?? (defaultLow.value ? bounds.value.min : bounds.value.def)))
/** inline style that carries the width for the panel (and #2538's split container). */
const panelStyle = computed(() => (width.value === null ? {} : { '--pf-panel-w': `${width.value}px` }))

const setLive = (px) => { live.value = clampPanelWidth(px, vw.value, reserve.value) }
function begin() { resizing.value = true; live.value = width.value }
function commit() {
  const px = live.value
  live.value = null
  resizing.value = false
  if (px === null) return
  fraction.value = toFraction(px, vw.value)
  writeStored(fraction.value)
}
// a press without movement must not pin the default as a stored width
function cancel() { live.value = null; resizing.value = false }
function setNow(px) {
  fraction.value = toFraction(clampPanelWidth(px, vw.value, reserve.value), vw.value)
  writeStored(fraction.value)
}
function reset() { live.value = null; resizing.value = false; fraction.value = null; writeStored(null) }

/** Shared viewport facts (module-level refs, kept fresh while at least one user is mounted). */
export const panelViewport = { vw, phone }
export const setPanelReserve = (px) => { reserve.value = px }
export const setPanelDefaultLow = (on) => { defaultLow.value = on }

export function usePortfolioPanelWidth() {
  onMounted(attach)
  onBeforeUnmount(detach)
  return { phone, width, bounds, panelStyle, resizing, setLive, begin, commit, cancel, setNow, reset }
}

/** Test hook: re-read storage and clear every transient value. */
export function __resetPortfolioPanelWidth() {
  fraction.value = readStored()
  live.value = null
  resizing.value = false
  vw.value = viewportNow()
  phone.value = false
  reserve.value = 0
  defaultLow.value = false
}
