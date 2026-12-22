import { computed, inject, onBeforeUnmount, onMounted, provide, ref } from 'vue'
import { clampNameWidth, nameWidthBounds, NAME_W_DEFAULT } from '@/utils/portfolioColumns'

// Issue #2470: the Session column width of one Portfolio grid. PortfolioRows creates it (it owns the inline
// `--pf-name-w`), the header's resize handle injects it. Stored values are clamped at USE (a window resize or
// a rotation self-heals), never rewritten; a live drag width is held here until the commit persists it.
export const PORTFOLIO_NAME_COL = Symbol('portfolio-name-col')

export function createPortfolioNameCol({ gridEl, viewOptions, selection }) {
  const { phone, nameWidth, setNameWidth, resetNameWidth } = viewOptions.useNameWidth()
  const live = ref(null)
  const resizing = ref(false)
  const gridW = ref(0)

  const cls = () => (phone.value ? 'phone' : 'desktop')
  const ctx = () => ({
    phone: phone.value,
    gridW: gridEl.value?.clientWidth || gridW.value,
    actW: gridEl.value?.querySelector('.pf-header-row .pf-cell-activity')?.offsetWidth || 0,
    selectMode: !!selection?.active,
  })
  const bounds = () => nameWidthBounds(ctx())
  // `gridW.value` is read so the computed re-evaluates on a window resize.
  const stored = computed(() => {
    void gridW.value
    return nameWidth.value === null ? null : clampNameWidth(nameWidth.value, ctx())
  })
  /** px written to `--pf-name-w`, or null (the CSS default applies). */
  const cssWidth = computed(() => live.value ?? stored.value)
  /** The width in effect, in px (for aria and keyboard maths). */
  const current = () => cssWidth.value ?? NAME_W_DEFAULT[cls()]

  function setLive(px) { live.value = clampNameWidth(px, ctx()) }
  function begin() { resizing.value = true; live.value = current() }
  function commit() {
    const px = live.value
    live.value = null
    resizing.value = false
    if (px !== null) setNameWidth(px)
  }
  // a press without movement must not pin the default as a stored width
  function cancel() { live.value = null; resizing.value = false }
  function setNow(px) { setNameWidth(clampNameWidth(px, ctx())) }
  function reset() { live.value = null; resizing.value = false; resetNameWidth() }

  const onWinResize = () => { gridW.value = gridEl.value?.clientWidth || 0 }
  onMounted(() => { onWinResize(); window.addEventListener('resize', onWinResize) })
  onBeforeUnmount(() => window.removeEventListener('resize', onWinResize))

  const col = { phone, resizing, cssWidth, current, bounds, setLive, begin, commit, cancel, setNow, reset }
  provide(PORTFOLIO_NAME_COL, col)
  return col
}

export const usePortfolioNameColInject = () => inject(PORTFOLIO_NAME_COL, null)
