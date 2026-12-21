// Portfolio time view model (issue #2438, P5). Pure: epoch ms and pixels in, view state out; nothing
// here reads the clock or the DOM. The view is {spanMs, pinned, rightMs, activeRange}: the time shown
// across the track (minus the right inset), whether the right edge follows "now", and the range button
// that produced it. The scale seam (`buildViewScale`) keeps the 16 px inset of #2448.

import { DAY_MS, HOUR_MS, TRACK_END_INSET_PX, createScale } from './portfolioTimeline'

export const ZOOM_STEP = 1.6
export const MAX_SPAN_MS = 90 * DAY_MS
export const MIN_SPAN_MS = 3 * HOUR_MS
export const RANGES = { '1d': DAY_MS, '1w': 7 * DAY_MS, '2w': 14 * DAY_MS, '6w': 42 * DAY_MS, all: 90 * DAY_MS }
export const RANGE_KEYS = Object.keys(RANGES)
export const RANGE_LABEL = { '1d': '1 day', '1w': '1 week', '2w': '2 weeks', '6w': '6 weeks', all: 'All (90 days)' }
export const DEFAULT_RANGE = '2w'
const LIMIT_EPS = 1e-6

export const clampSpan = (spanMs) => Math.min(MAX_SPAN_MS, Math.max(MIN_SPAN_MS, spanMs))

export function defaultView() {
  return { spanMs: RANGES[DEFAULT_RANGE], pinned: true, rightMs: null, activeRange: DEFAULT_RANGE }
}

/** Time at the now-aligned right edge of the drawing area. */
export const rightOf = (view, nowMs) => (view.pinned || view.rightMs === null ? nowMs : Math.min(view.rightMs, nowMs))

/**
 * The scale of a view: `x(right) = trackPx - inset`, `pxPerMs = (trackPx - inset) / spanMs`. `widthPx`
 * stays the cell width, `endMs` is the time at the cell's right edge.
 */
export function buildViewScale({ nowMs, trackPx, view, insetPx = TRACK_END_INSET_PX }) {
  const xr = Math.max(trackPx - insetPx, 1)
  const pxPerMs = xr / view.spanMs
  const right = rightOf(view, nowMs)
  const originMs = right - view.spanMs
  return createScale({ originMs, endMs: originMs + trackPx / pxPerMs, pxPerMs, widthPx: trackPx })
}

/** Right edge clamped to <= now and the visible left >= now - 90 d. */
export function clampRight(rightMs, spanMs, nowMs) {
  return Math.max(Math.min(rightMs, nowMs), nowMs - MAX_SPAN_MS + spanMs)
}

function withRight(view, rightMs, nowMs, pxPerMs, extra = {}) {
  const right = clampRight(rightMs, view.spanMs, nowMs)
  const pinned = right >= nowMs - 0.5 / pxPerMs
  return { ...view, ...extra, pinned, rightMs: pinned ? null : right }
}

export const canZoomIn = (view) => view.spanMs > MIN_SPAN_MS + LIMIT_EPS
export const canZoomOut = (view) => view.spanMs < MAX_SPAN_MS - LIMIT_EPS

/** Zoom by `factor` (> 1 in) keeping the time under `anchorPx` fixed; clamps at the limits. */
export function zoomAt(view, { factor, anchorPx, trackPx, nowMs, insetPx = TRACK_END_INSET_PX }) {
  const xr = Math.max(trackPx - insetPx, 1)
  const span = clampSpan(view.spanMs / factor)
  if (Math.abs(span - view.spanMs) < LIMIT_EPS) return view
  const p = xr / view.spanMs
  const right = rightOf(view, nowMs)
  const tA = right - (xr - anchorPx) / p
  const p2 = xr / span
  const next = { ...view, spanMs: span }
  return withRight(next, tA + (xr - anchorPx) / p2, nowMs, p2, { activeRange: null })
}

/** Drag by `dxPx` (positive = content moves right = back in time). */
export function panBy(view, dxPx, { trackPx, nowMs, insetPx = TRACK_END_INSET_PX }) {
  const p = Math.max(trackPx - insetPx, 1) / view.spanMs
  return withRight(view, rightOf(view, nowMs) - dxPx / p, nowMs, p)
}

/** Keyboard pan: `fraction` of the visible span, positive = forward in time. */
export function panByFraction(view, fraction, { trackPx, nowMs, insetPx = TRACK_END_INSET_PX, visibleFraction = 1 }) {
  const p = Math.max(trackPx - insetPx, 1) / view.spanMs
  return withRight(view, rightOf(view, nowMs) + fraction * view.spanMs * visibleFraction, nowMs, p)
}

export const jumpToNow = (view) => ({ ...view, pinned: true, rightMs: null })

export function applyRange(view, key) {
  if (!RANGES[key]) return view
  return { spanMs: RANGES[key], pinned: true, rightMs: null, activeRange: key }
}

/** Resize / scope change: the span is kept, the right edge is re-clamped (or stays pinned). */
export function clampView(view, nowMs) {
  const spanMs = clampSpan(view.spanMs)
  if (view.pinned || view.rightMs === null) return { ...view, spanMs, pinned: true, rightMs: null }
  const right = clampRight(view.rightMs, spanMs, nowMs)
  return { ...view, spanMs, rightMs: right, pinned: right >= nowMs }
}

/** Pinned and the visible part of the track reaches the track's right end (phone native scroll). */
export function isAtNow(view, viewport) {
  return !!view.pinned && viewport.visToPx >= viewport.trackPx - 1
}

/** Time range of the visible track portion. */
export function visibleWindow(scale, viewport) {
  return { leftMs: scale.t(viewport.visFromPx), rightMs: scale.t(viewport.visToPx) }
}

/** Anchor for button / key zoom: right edge when pinned, else the centre of the visible portion. */
export function buttonAnchorPx(view, viewport, insetPx = TRACK_END_INSET_PX) {
  return view.pinned ? viewport.trackPx - insetPx : (viewport.visFromPx + viewport.visToPx) / 2
}

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n) => String(n).padStart(2, '0')

/** "Dec 19 09:30 – now" for spans under 2 days, else "Dec 5 – Dec 19"; a year when it differs / crosses. */
export function formatRangeText(leftMs, rightMs, { pinned = false, nowMs = rightMs } = {}) {
  const a = new Date(leftMs)
  const b = new Date(rightMs)
  const thisYear = new Date(nowMs).getFullYear()
  const year = a.getFullYear() !== b.getFullYear() || a.getFullYear() !== thisYear
  const day = (d) => `${MONTH[d.getMonth()]} ${d.getDate()}${year ? ` ${d.getFullYear()}` : ''}`
  const short = rightMs - leftMs < 2 * DAY_MS
  const time = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (short) {
    const sameDay = a.toDateString() === b.toDateString()
    const left = `${day(a)} ${time(a)}`
    const right = pinned ? 'now' : sameDay ? time(b) : `${day(b)} ${time(b)}`
    return `${left} – ${right}`
  }
  return `${day(a)} – ${pinned ? 'now' : day(b)}`
}
