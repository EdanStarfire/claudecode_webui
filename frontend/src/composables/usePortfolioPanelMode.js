import { computed, ref, watch } from 'vue'
import { panelViewport, setPanelDefaultLow, setPanelReserve, usePortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'

// Issue #2538: how the Portfolio turn panel is shown. One module-level state (like the width of #2535), so the
// panel, the page layout, the header toggle and the Esc rules read the same facts.
//  - `modal`   viewport < 1100 px (phones included): the panel blocks the page exactly as before (backdrop, inert, focus trap).
//  - `flyin`   desktop default: the same fly-in, but non-blocking (no backdrop, nothing inert, the timeline stays live).
//  - `split`   desktop opt-in: the panel is docked beside the timeline, which narrows; the width is #2535's (a stored width applies to
//              both modes; with none stored the split view opens at the lower bound, about 1/3, the fly-in at 760 px).
// The choice (`flyin` | `split`) is per browser, validated on read; it only takes effect on a desktop viewport.
export const PANEL_MODE_KEY = 'webui-portfolio-panel-mode'
export const DESKTOP_MIN_WIDTH = 1100
export const PHONE_MAX_WIDTH = 600
export const SPLIT_MIN_TIMELINE = 640
const MODES = ['flyin', 'split']

function read() {
  try { const v = window.localStorage.getItem(PANEL_MODE_KEY); return MODES.includes(v) ? v : 'flyin' } catch { return 'flyin' }
}
const choice = ref(read())
const vw = panelViewport.vw
const desktop = computed(() => vw.value >= DESKTOP_MIN_WIDTH)
const modal = computed(() => !desktop.value)
/** The mode in effect: 'modal' | 'flyin' | 'split'. */
const effective = computed(() => (!desktop.value ? 'modal' : choice.value))
const split = computed(() => effective.value === 'split')
const showToggle = computed(() => vw.value > PHONE_MAX_WIDTH)
const toggleReason = computed(() => (desktop.value ? '' : `Split view needs a window at least ${DESKTOP_MIN_WIDTH} px wide`))
// the timeline keeps room while docked: the width composable caps the panel by it
watch(split, (on) => { setPanelReserve(on ? SPLIT_MIN_TIMELINE : 0); setPanelDefaultLow(on) }, { immediate: true })

function setMode(m) {
  if (!MODES.includes(m)) return false
  choice.value = m
  try { window.localStorage.setItem(PANEL_MODE_KEY, m) } catch { /* blocked or full: keep the in-memory value */ }
  return true
}
const toggle = () => { if (desktop.value) setMode(choice.value === 'split' ? 'flyin' : 'split') }

/** Call from a component: keeps the viewport facts fresh while it is mounted. */
export function usePortfolioPanelMode() {
  usePortfolioPanelWidth()
  return { choice, effective, desktop, modal, split, showToggle, toggleReason, setMode, toggle }
}

/** Non-component access (the controller's Esc rules): needs a mounted user of usePortfolioPanelMode for a fresh viewport. */
export const panelIsModal = () => modal.value

/** Test hook. */
export function __resetPortfolioPanelMode() { choice.value = read() }
