import { describe, it, expect } from 'vitest'
import {
  ZOOM_STEP, MAX_SPAN_MS, MIN_SPAN_MS, RANGES, applyRange, buildViewScale, buttonAnchorPx, canZoomIn, canZoomOut, clampView,
  defaultView, formatRangeText, isAtNow, jumpToNow, panBy, panByFraction, visibleWindow, zoomAt,
} from '@/utils/portfolioView'
import { buildTrackScale, DAY_MS, HOUR_MS, TRACK_END_INSET_PX } from '@/utils/portfolioTimeline'

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime()
const TRACK = 1000
const ctx = { trackPx: TRACK, nowMs: NOW }
const rightOf = (v) => (v.pinned ? NOW : v.rightMs)
const timeAt = (v, px) => buildViewScale({ nowMs: NOW, trackPx: TRACK, view: v }).t(px)

describe('buildViewScale', () => {
  it('the default view equals the P4 track scale (inset kept, now 16 px in)', () => {
    const a = buildViewScale({ nowMs: NOW, trackPx: 900, view: defaultView() })
    const b = buildTrackScale({ nowMs: NOW, viewportPx: 900 })
    expect(a.pxPerMs).toBeCloseTo(b.pxPerMs, 12)
    expect(a.originMs).toBeCloseTo(b.originMs, 3)
    expect(a.widthPx).toBe(900)
    expect(a.x(NOW)).toBeCloseTo(900 - TRACK_END_INSET_PX)
    expect(a.endMs).toBeCloseTo(a.t(900), 3)
  })
  it('an unpinned view ends at its right edge', () => {
    const v = { ...defaultView(), pinned: false, rightMs: NOW - 5 * DAY_MS }
    expect(buildViewScale({ nowMs: NOW, trackPx: TRACK, view: v }).x(NOW - 5 * DAY_MS)).toBeCloseTo(TRACK - TRACK_END_INSET_PX)
  })
})

describe('zoomAt', () => {
  it('zoom in divides the span by 1.6 and keeps the anchor time fixed', () => {
    const v = { spanMs: 14 * DAY_MS, pinned: false, rightMs: NOW - 10 * DAY_MS, activeRange: '2w' }
    const out = zoomAt(v, { factor: ZOOM_STEP, anchorPx: 300, ...ctx })
    expect(out.spanMs).toBeCloseTo(14 * DAY_MS / ZOOM_STEP)
    expect(timeAt(out, 300)).toBeCloseTo(timeAt(v, 300), -1)
    expect(out.activeRange).toBeNull()
  })
  it('zoom out is the inverse', () => {
    const v = { spanMs: 7 * DAY_MS, pinned: false, rightMs: NOW - 20 * DAY_MS, activeRange: null }
    const out = zoomAt(v, { factor: 1 / ZOOM_STEP, anchorPx: 600, ...ctx })
    expect(out.spanMs).toBeCloseTo(7 * DAY_MS * ZOOM_STEP)
    expect(timeAt(out, 600)).toBeCloseTo(timeAt(v, 600), -1)
  })
  it('a right-edge anchor stays pinned', () => {
    const out = zoomAt(defaultView(), { factor: ZOOM_STEP, anchorPx: TRACK - TRACK_END_INSET_PX, ...ctx })
    expect(out.pinned).toBe(true)
    expect(out.rightMs).toBeNull()
  })
  it('a centre anchor unpins when it moves the right edge into the past', () => {
    const out = zoomAt(defaultView(), { factor: ZOOM_STEP, anchorPx: 400, ...ctx })
    expect(out.pinned).toBe(false)
    expect(out.rightMs).toBeLessThan(NOW)
  })
  it('clamps at the limits instead of rejecting, and is a no-op at the limit', () => {
    const near = { ...defaultView(), spanMs: MIN_SPAN_MS * 1.2 }
    expect(zoomAt(near, { factor: 10, anchorPx: 500, ...ctx }).spanMs).toBe(MIN_SPAN_MS)
    const atMin = { ...defaultView(), spanMs: MIN_SPAN_MS }
    expect(zoomAt(atMin, { factor: ZOOM_STEP, anchorPx: 500, ...ctx })).toBe(atMin)
    const atMax = { ...defaultView(), spanMs: MAX_SPAN_MS }
    expect(zoomAt(atMax, { factor: 1 / ZOOM_STEP, anchorPx: 500, ...ctx })).toBe(atMax)
    expect(zoomAt({ ...defaultView(), spanMs: 80 * DAY_MS }, { factor: 0.5, anchorPx: 500, ...ctx }).spanMs).toBe(MAX_SPAN_MS)
  })
  it('never shows more than 90 days back', () => {
    const v = { spanMs: 40 * DAY_MS, pinned: false, rightMs: NOW - 45 * DAY_MS, activeRange: null }
    const out = zoomAt(v, { factor: 1 / ZOOM_STEP, anchorPx: 100, ...ctx })
    expect(rightOf(out) - out.spanMs).toBeGreaterThanOrEqual(NOW - MAX_SPAN_MS - 1)
  })
  it('canZoomIn / canZoomOut reflect the limits', () => {
    expect(canZoomIn({ spanMs: MIN_SPAN_MS })).toBe(false)
    expect(canZoomOut({ spanMs: MAX_SPAN_MS })).toBe(false)
    expect(canZoomIn(defaultView()) && canZoomOut(defaultView())).toBe(true)
  })
})

describe('pan, jump, range', () => {
  it('dragging right goes back in time and clamps at 90 days', () => {
    const out = panBy(defaultView(), 100, ctx)
    expect(out.pinned).toBe(false)
    expect(out.rightMs).toBeLessThan(NOW)
    const far = panBy(defaultView(), 1e9, ctx)
    expect(rightOf(far) - far.spanMs).toBeCloseTo(NOW - MAX_SPAN_MS)
  })
  it('dragging left past now stays pinned; exactly one pixel off is unpinned', () => {
    const back = panBy(defaultView(), 50, ctx)
    expect(panBy(back, -500, ctx).pinned).toBe(true)
    const p = (TRACK - TRACK_END_INSET_PX) / defaultView().spanMs
    expect(panBy(defaultView(), 1, ctx).pinned).toBe(false)
    expect(panBy(defaultView(), 0.4, ctx).pinned).toBe(true)
    expect(p).toBeGreaterThan(0)
  })
  it('keyboard pan moves a quarter of the visible span', () => {
    const out = panByFraction(defaultView(), -0.25, ctx)
    expect(NOW - out.rightMs).toBeCloseTo(0.25 * 14 * DAY_MS)
    expect(panByFraction(out, 0.25, ctx).pinned).toBe(true)
    const half = panByFraction(defaultView(), -0.25, { ...ctx, visibleFraction: 0.5 })
    expect(NOW - half.rightMs).toBeCloseTo(0.125 * 14 * DAY_MS)
  })
  it('range buttons fill the track, pin, and stay active through pan; zoom clears them', () => {
    const v = applyRange({ ...defaultView(), pinned: false, rightMs: NOW - DAY_MS }, '1w')
    expect(v).toEqual({ spanMs: RANGES['1w'], pinned: true, rightMs: null, activeRange: '1w' })
    expect(buildViewScale({ nowMs: NOW, trackPx: TRACK, view: v }).x(NOW - 7 * DAY_MS)).toBeCloseTo(0)
    expect(panBy(v, 40, ctx).activeRange).toBe('1w')
    expect(zoomAt(v, { factor: ZOOM_STEP, anchorPx: 500, ...ctx }).activeRange).toBeNull()
    expect(applyRange(v, 'bogus')).toBe(v)
    expect(applyRange(v, 'all').spanMs).toBe(MAX_SPAN_MS)
  })
  it('jumpToNow repins and keeps span and range', () => {
    const v = { spanMs: 3 * DAY_MS, pinned: false, rightMs: NOW - 4 * DAY_MS, activeRange: '1w' }
    expect(jumpToNow(v)).toEqual({ spanMs: 3 * DAY_MS, pinned: true, rightMs: null, activeRange: '1w' })
  })
  it('resize keeps the span and re-clamps the right edge', () => {
    const v = { spanMs: 14 * DAY_MS, pinned: false, rightMs: NOW + 5 * DAY_MS, activeRange: null }
    const out = clampView(v, NOW)
    expect(out.spanMs).toBe(14 * DAY_MS)
    expect(out.pinned).toBe(true)
    expect(clampView({ ...v, rightMs: NOW - 200 * DAY_MS }, NOW).rightMs).toBeCloseTo(NOW - MAX_SPAN_MS + 14 * DAY_MS)
  })
})

describe('viewport helpers and text', () => {
  const view = defaultView()
  it('isAtNow needs a pinned view whose visible part reaches the track end', () => {
    expect(isAtNow(view, { trackPx: 600, visFromPx: 0, visToPx: 600 })).toBe(true)
    expect(isAtNow(view, { trackPx: 600, visFromPx: 0, visToPx: 92 })).toBe(false)
    expect(isAtNow({ ...view, pinned: false, rightMs: NOW - 1 }, { trackPx: 600, visFromPx: 0, visToPx: 600 })).toBe(false)
  })
  it('visibleWindow maps the visible pixels to time', () => {
    const scale = buildViewScale({ nowMs: NOW, trackPx: TRACK, view })
    const w = visibleWindow(scale, { trackPx: TRACK, visFromPx: 0, visToPx: TRACK })
    expect(w.leftMs).toBeCloseTo(NOW - 14 * DAY_MS)
    expect(w.rightMs).toBeGreaterThan(NOW)
  })
  it('button anchor: right edge when pinned, centre of the visible part otherwise', () => {
    expect(buttonAnchorPx(view, { trackPx: TRACK, visFromPx: 0, visToPx: TRACK })).toBe(TRACK - TRACK_END_INSET_PX)
    expect(buttonAnchorPx({ ...view, pinned: false }, { trackPx: 600, visFromPx: 100, visToPx: 300 })).toBe(200)
  })
  it('range text: short span with times, long span with dates, now when pinned, year when it differs', () => {
    const t = (...a) => new Date(...a).getTime()
    expect(formatRangeText(t(2026, 11, 19, 9, 30), NOW, { pinned: true, nowMs: NOW })).toBe('Dec 19 09:30 – now')
    expect(formatRangeText(t(2026, 11, 19, 9, 30), t(2026, 11, 19, 21, 30), { nowMs: NOW })).toBe('Dec 19 09:30 – 21:30')
    expect(formatRangeText(t(2026, 11, 5), NOW, { pinned: true, nowMs: NOW })).toBe('Dec 5 – now')
    expect(formatRangeText(t(2026, 10, 5), t(2026, 11, 19), { nowMs: NOW })).toBe('Nov 5 – Dec 19')
    expect(formatRangeText(t(2026, 11, 20), t(2027, 0, 10), { nowMs: NOW })).toBe('Dec 20 2026 – Jan 10 2027')
    expect(formatRangeText(t(2025, 5, 1), t(2025, 5, 20), { nowMs: NOW })).toBe('Jun 1 2025 – Jun 20 2025')
    expect(HOUR_MS).toBe(3600000)
  })
})
