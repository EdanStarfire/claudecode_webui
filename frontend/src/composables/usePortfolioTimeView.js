import { computed, inject, provide, ref, watch } from 'vue'
import { usePortfolioNow } from './usePortfolioNow'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { readTimeSpan, writeTimeSpan } from '@/utils/portfolioPersist'
import { TRACK_END_INSET_PX, TRACK_MIN_PX } from '@/utils/portfolioTimeline'
import {
  RANGE_KEYS, ZOOM_STEP, applyRange, buildViewScale, buttonAnchorPx, canZoomIn, canZoomOut, clampView, defaultView,
  formatRangeText, isAtNow, jumpToNow, panBy, panByFraction, visibleWindow, zoomAt,
} from '@/utils/portfolioView'

// Issue #2438 (Portfolio P5): the ONE time view of the Portfolio page. State is the pure view model
// (`utils/portfolioView.js`) plus the measured track viewport; PortfolioView creates and provides it,
// PortfolioRows injects it (and creates its own when mounted standalone). It owns the server-aligned
// "now" (shared 60 s tick + a bump on every stint change so an opened stint never starts right of now).
export const PORTFOLIO_TIME_VIEW = Symbol('portfolio-time-view')

export function createPortfolioTimeView() {
  const stints = usePortfolioStintsStore()
  const { now } = usePortfolioNow()
  const bump = ref(0)
  const nowTick = ref(0) // bumped by every jump to now: PortfolioRows resets its native horizontal scroll
  watch(() => stints.byId, () => { bump.value++ })
  const nowMs = computed(() => { now.value; bump.value; return stints.alignedNow() })

  // Issue #2462: the span and range persist per browser; the window itself always starts pinned at now.
  const saved = readTimeSpan()
  const view = ref(saved ? { ...defaultView(), spanMs: saved.spanMs, activeRange: saved.range } : defaultView())
  watch(() => [view.value.spanMs, view.value.activeRange], () => writeTimeSpan(view.value))
  const trackPx = ref(TRACK_MIN_PX)
  // Visible part of the track cell in cell pixels (on a phone the grid scrolls natively under the sticky columns).
  const visible = ref({ from: 0, to: TRACK_MIN_PX })
  const viewport = computed(() => ({
    trackPx: trackPx.value,
    visFromPx: Math.max(0, Math.min(visible.value.from, trackPx.value)),
    visToPx: Math.max(0, Math.min(visible.value.to, trackPx.value)),
  }))
  const scale = computed(() => buildViewScale({ nowMs: nowMs.value, trackPx: trackPx.value, view: view.value }))
  const window_ = computed(() => visibleWindow(scale.value, viewport.value))
  const rangeText = computed(() => formatRangeText(window_.value.leftMs, window_.value.rightMs, { pinned: view.value.pinned && isAtNow(view.value, viewport.value), nowMs: nowMs.value }))
  const atNow = computed(() => isAtNow(view.value, viewport.value))
  const zoomInOk = computed(() => canZoomIn(view.value))
  const zoomOutOk = computed(() => canZoomOut(view.value))
  const visibleFraction = computed(() => Math.max(0.05, (viewport.value.visToPx - viewport.value.visFromPx) / Math.max(1, trackPx.value - TRACK_END_INSET_PX)))
  const ctx = () => ({ trackPx: trackPx.value, nowMs: nowMs.value })

  function setTrackPx(px) {
    if (!(px > 0) || px === trackPx.value) return
    trackPx.value = px
    view.value = clampView(view.value, nowMs.value)
  }
  function setVisible(from, to) {
    if (visible.value.from === from && visible.value.to === to) return
    visible.value = { from, to }
  }
  function zoomAtPx(factor, anchorPx) {
    view.value = zoomAt(view.value, { factor, anchorPx, ...ctx() })
  }
  /** Button / key zoom: dir > 0 in, < 0 out. */
  function zoomStep(dir) {
    zoomAtPx(dir > 0 ? ZOOM_STEP : 1 / ZOOM_STEP, buttonAnchorPx(view.value, viewport.value))
  }
  function pan(dxPx) { view.value = panBy(view.value, dxPx, ctx()) }
  /** Keyboard pan by a fraction of the visible span (positive = forward in time). */
  function panFraction(fraction) {
    view.value = panByFraction(view.value, fraction, { ...ctx(), visibleFraction: visibleFraction.value })
  }
  function toNow() { view.value = jumpToNow(view.value); nowTick.value++ }
  function setRange(key) { if (RANGE_KEYS.includes(key)) view.value = applyRange(view.value, key) }
  /** Scope change: the span stays, the right edge follows now again. */
  function repin() { view.value = jumpToNow(view.value) }

  return {
    view, nowMs, trackPx, viewport, scale, rangeText, atNow, canZoomIn: zoomInOk, canZoomOut: zoomOutOk,
    visibleRange: window_, nowTick, activeRange: computed(() => view.value.activeRange),
    setTrackPx, setVisible, zoomAtPx, zoomStep, pan, panFraction, toNow, setRange, repin,
  }
}

export function providePortfolioTimeView() {
  const tv = createPortfolioTimeView()
  provide(PORTFOLIO_TIME_VIEW, tv)
  return tv
}

/** The provided view, or a new one provided from here (standalone mounts / tests). Call from setup only. */
export function usePortfolioTimeView() {
  return inject(PORTFOLIO_TIME_VIEW, null) ?? providePortfolioTimeView()
}
