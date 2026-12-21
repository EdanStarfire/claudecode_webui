import { describe, it, expect } from 'vitest'
import {
  createScale, buildTrackScale, visibleRange, clipSegment, mergeStints, drawRects, unionStints,
  applyTransition, buildLifeline, axisTicks, stintTooltip, formatSpan, normalizeSessionStints,
  computeOffsetMs, openStintStart, NOW_LABEL_CLEARANCE_PX, TRACK_END_INSET_PX, TRACK_METRICS,
  markerGeometry, endMarkerSpec, DAY_MS, HOUR_MS, MIN_MS,
} from '@/utils/portfolioTimeline'

const st = (type, startMs, endMs, inferred = false) => ({ type, startMs, endMs, inferred })
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

describe('scale', () => {
  it('maps time <-> px and never goes below 600 px', () => {
    const s = buildTrackScale({ nowMs: NOW, viewportPx: 300 })
    expect(s.widthPx).toBeCloseTo(600)
    expect(s.x(NOW)).toBeCloseTo(600 - TRACK_END_INSET_PX)
    expect(s.x(s.originMs)).toBe(0)
    expect(s.t(s.x(NOW - 3 * DAY_MS))).toBeCloseTo(NOW - 3 * DAY_MS)
    expect(buildTrackScale({ nowMs: NOW, viewportPx: 1000 }).widthPx).toBeCloseTo(1000)
  })
  it('keeps a 16 px right inset (issue #2448) and an explicit inset is honoured', () => {
    expect(TRACK_END_INSET_PX).toBe(16)
    const s = buildTrackScale({ nowMs: NOW, viewportPx: 1000 })
    expect(s.x(NOW)).toBeCloseTo(984)
    expect(s.endMs).toBe(NOW)
    expect(s.originMs).toBe(NOW - 14 * DAY_MS)
    expect(buildTrackScale({ nowMs: NOW, viewportPx: 1000, rightInsetPx: 0 }).x(NOW)).toBeCloseTo(1000)
  })
  it('a tiny open stint keeps its end at or left of the now line', () => {
    const s = buildTrackScale({ nowMs: NOW, viewportPx: 1000 })
    const [r] = drawRects([st('processing', NOW - 1000, null)], s, NOW)
    expect(r.x + r.w).toBeLessThanOrEqual(s.x(NOW) + 1e-9)
  })
  it('visibleRange and clipSegment', () => {
    const s = createScale({ originMs: 0, endMs: 1000, pxPerMs: 1 })
    expect(visibleRange(s, 100, 200, 50)).toEqual({ fromMs: 50, toMs: 350 })
    const r = { fromMs: 100, toMs: 200 }
    expect(clipSegment({ startMs: 0, endMs: 50 }, r)).toBeNull()
    expect(clipSegment({ startMs: 150, endMs: 400 }, r)).toMatchObject({ startMs: 150, endMs: 200 })
    expect(clipSegment({ startMs: 0, endMs: 1000 }, r)).toMatchObject({ startMs: 100, endMs: 200 })
  })
})

describe('mergeStints / drawRects', () => {
  const ppm = 600 / (14 * DAY_MS) // ~0.0000005 px/ms
  it('merges only the same type when the gap is under 1.5 px', () => {
    const tiny = 1.5 / ppm / 2
    const m = mergeStints([st('paused', 0, 10), st('paused', 10 + tiny, 20 + tiny), st('error', 5, 6)], ppm)
    expect(m.map((x) => [x.type, x.count])).toEqual([['paused', 2], ['error', 1]])
    const far = mergeStints([st('paused', 0, 10), st('paused', 10 + 2 / ppm, 20 + 2 / ppm)], ppm)
    expect(far).toHaveLength(2)
    const mixed = mergeStints([st('paused', 0, 10), st('processing', 10, 20)], ppm)
    expect(mixed).toHaveLength(2)
  })
  it('open stint ends at now; inferred end is flagged; min width 1.5 px; warnings drawn last', () => {
    const scale = buildTrackScale({ nowMs: NOW, viewportPx: 600 })
    const rects = drawRects([
      st('error', NOW - HOUR_MS, null),
      st('processing', NOW - 2 * HOUR_MS, NOW - HOUR_MS - 5 * MIN_MS, true),
      st('paused', NOW - 5 * DAY_MS, NOW - 5 * DAY_MS + 1000),
    ], scale, NOW)
    expect(rects.map((r) => r.type)).toEqual(['processing', 'paused', 'error'])
    const err = rects.find((r) => r.type === 'error')
    expect(err.open).toBe(true)
    expect(err.x + err.w).toBeCloseTo(scale.x(NOW))
    expect(rects.find((r) => r.type === 'processing').approxEnd).toBe(true)
    expect(rects.find((r) => r.type === 'paused').w).toBe(1.5)
  })
  it('culls stints outside the range', () => {
    const scale = buildTrackScale({ nowMs: NOW, viewportPx: 600 })
    const r = drawRects([st('paused', NOW - 20 * DAY_MS, NOW - 19 * DAY_MS)], scale, NOW)
    expect(r).toEqual([])
  })
})

describe('unionStints', () => {
  it('priority error > paused > processing per interval', () => {
    const u = unionStints([
      [st('processing', 0, 100)],
      [st('paused', 20, 60)],
      [st('error', 40, 80)],
    ], 1, 1000)
    expect(u.map((x) => [x.type, x.startMs, x.endMs])).toEqual([
      ['processing', 0, 20], ['paused', 20, 40], ['error', 40, 80], ['processing', 80, 100],
    ])
  })
  it('open child stints extend to now; empty input is empty', () => {
    expect(unionStints([[st('error', 50, null)]], 1, 90)[0]).toMatchObject({ startMs: 50, endMs: 90 })
    expect(unionStints([], 1, 90)).toEqual([])
  })
})

describe('applyTransition (live reducer)', () => {
  const base = { stints: [st('paused', 100, null)] }
  it('closes the open stint and opens the next', () => {
    const e = applyTransition(base, { prevKey: 'paused', nextKey: 'processing', atMs: 200 })
    expect(e.stints).toEqual([st('paused', 100, 200), st('processing', 200, null)])
    expect(base.stints[0].endMs).toBeNull() // immutable
  })
  it('non-stint status only closes; same key is a no-op', () => {
    expect(applyTransition(base, { prevKey: 'paused', nextKey: 'idle', atMs: 200 }).stints).toEqual([st('paused', 100, 200)])
    expect(applyTransition(base, { prevKey: 'paused', nextKey: 'paused', atMs: 200 })).toBe(base)
  })
  it('opens from nothing', () => {
    expect(applyTransition({ stints: [] }, { prevKey: 'idle', nextKey: 'error', atMs: 5 }).stints).toEqual([st('error', 5, null)])
  })
  it('openStintStart finds the open stint of a type', () => {
    expect(openStintStart(base, 'paused')).toBe(100)
    expect(openStintStart(base, 'error')).toBeNull()
  })
})

describe('buildLifeline (T4)', () => {
  it('live: solid to now; no tail', () => {
    expect(buildLifeline({ createdMs: 0, firstSeenMs: 10, hasLifecycle: true, activityMs: 20, live: true, nowMs: 1e6 }))
      .toEqual({ startMs: 10, endMs: 1e6, dotted: false, quietTail: null })
  })
  it('stopped with old activity: solid to activity plus a quiet tail', () => {
    const l = buildLifeline({ createdMs: 0, firstSeenMs: 10, hasLifecycle: true, activityMs: 500, live: false, nowMs: 1e6 })
    expect(l.endMs).toBe(500)
    expect(l.quietTail).toEqual({ fromMs: 500, toMs: 1e6 })
  })
  it('recent activity has no tail', () => {
    const l = buildLifeline({ createdMs: 0, firstSeenMs: 10, hasLifecycle: true, activityMs: 1e6 - 1000, live: false, nowMs: 1e6 })
    expect(l.quietTail).toBeNull()
  })
  it('no lifecycle rows: dotted from created_at, distinct from the tail', () => {
    const l = buildLifeline({ createdMs: 5, firstSeenMs: null, hasLifecycle: false, activityMs: 500, live: false, nowMs: 1e6 })
    expect(l.dotted).toBe(true)
    expect(l.startMs).toBe(5)
    expect(l.quietTail).not.toBeNull()
  })
  it('null without any start', () => {
    expect(buildLifeline({ hasLifecycle: false, live: true, nowMs: 1 })).toBeNull()
  })
})

describe('axisTicks', () => {
  it('one tick per local midnight with "Sat 19" labels; labels near Now are dropped', () => {
    const scale = buildTrackScale({ nowMs: NOW, viewportPx: 1400 })
    const ticks = axisTicks(scale, NOW)
    expect(ticks.length).toBeGreaterThanOrEqual(14)
    expect(ticks.length).toBeLessThanOrEqual(15)
    expect(ticks[0].label).toMatch(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{1,2}$/)
    for (const t of ticks) expect(new Date(t.t).getHours()).toBe(0)
    const nowX = scale.x(NOW)
    for (const t of ticks) expect(t.showLabel).toBe(Math.abs(nowX - t.x) >= NOW_LABEL_CLEARANCE_PX)
  })
  it('stays on local midnight across a DST change', () => {
    const prev = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      const now = new Date(2026, 2, 12, 12, 0).getTime() // after the Mar 8 spring-forward
      const scale = buildTrackScale({ nowMs: now, viewportPx: 1400 })
      const ticks = axisTicks(scale, now)
      expect(ticks.length).toBeGreaterThanOrEqual(14)
      for (const t of ticks) {
        const d = new Date(t.t)
        expect([d.getHours(), d.getMinutes()]).toEqual([0, 0])
      }
      const gaps = ticks.slice(1).map((t, i) => (t.t - ticks[i].t) / HOUR_MS)
      expect(gaps).toContain(23)
    } finally {
      if (prev === undefined) delete process.env.TZ
      else process.env.TZ = prev
    }
  })
})

describe('tooltip text', () => {
  const fmt = (ms) => `t${ms}`
  const span = (ms) => `${ms}ms`
  it('single, open, approximate and merged', () => {
    const m = mergeStints([st('processing', 0, 100)], 1)[0]
    expect(stintTooltip(m, { fmt, span })).toBe('Processing · t0 – t100 (100ms)')
    const open = mergeStints([st('paused', 0, null)], 1, 50)[0]
    expect(stintTooltip(open, { nowMs: 50, fmt, span })).toBe('Paused on you · t0 – now (50ms)')
    const approx = mergeStints([st('error', 0, 10, true)], 1)[0]
    expect(stintTooltip(approx, { fmt, span })).toMatch(/approx\. end$/)
    const merged = mergeStints([st('error', 0, 10), st('error', 10, 30)], 1)[0]
    expect(stintTooltip(merged, { fmt, span })).toBe('2 error stints, total 30ms')
  })
  it('real formatter', () => {
    expect(formatSpan(75 * MIN_MS)).toBe('1h 15m')
    expect(formatSpan(10)).toBe('<1m')
    expect(formatSpan(DAY_MS + 3 * HOUR_MS)).toBe('1d 3h')
  })
})

describe('API normalisation and clock alignment (AC9)', () => {
  it('converts epoch seconds as-is and sorts', () => {
    const e = normalizeSessionStints({
      created_at: 10, first_seen_at: 20, has_lifecycle_rows: true,
      stints: [{ type: 'error', start: 300, end: null }, { type: 'paused', start: 100, end: 200, end_inferred: true }, { type: 'bogus', start: 1 }],
    })
    expect(e.stints).toEqual([st('paused', 100000, 200000, true), st('error', 300000, null)])
    expect(e.hasLifecycle).toBe(true)
    expect(e.firstSeenMs).toBe(20000)
  })
  it('a skewed client clock does not shift stints relative to now', () => {
    const serverNow = 1_800_000_000
    for (const skew of [-HOUR_MS, 0, HOUR_MS]) {
      const clientNow = serverNow * 1000 + skew
      const offset = computeOffsetMs(serverNow, clientNow - 50, clientNow + 50)
      const alignedNow = clientNow + offset
      const scale = buildTrackScale({ nowMs: alignedNow, viewportPx: 600 })
      const x = scale.x((serverNow - 3600) * 1000)
      expect(x).toBeCloseTo(600 - TRACK_END_INSET_PX - (3600 * 1000 * (600 - TRACK_END_INSET_PX)) / (14 * DAY_MS), 3)
    }
  })
})

describe('end marker (issue #2448)', () => {
  it('geometry: R is size / 2 and everything fits the inset', () => {
    for (const size of [16, 12]) {
      const g = markerGeometry(size)
      expect(g.halo).toBe(size / 2)
      expect(g.ring.stroke).toBeGreaterThanOrEqual(1.5)
      expect(g.unread.outer + 1).toBeLessThanOrEqual(TRACK_END_INSET_PX)
      expect(g.pulse.r + g.pulse.stroke / 2).toBeLessThan(TRACK_END_INSET_PX)
      expect(g.filled).toBeLessThan(g.halo)
    }
    expect(markerGeometry(16).R).toBe(8)
    expect(markerGeometry(12).R).toBe(6)
    expect(markerGeometry(16).unread.ringStroke).toBe(2.5)
    expect(markerGeometry(12).unread.ringStroke).toBe(2)
  })
  it('density table', () => {
    expect(TRACK_METRICS.normal).toEqual({ rowH: 34, barH: 14, marker: 16 })
    expect(TRACK_METRICS.compact).toEqual({ rowH: 26, barH: 12, marker: 12 })
  })
  const life = { endMs: 123 }
  it.each([
    ['processing', 'filled', true], ['paused', 'half', true], ['error', 'triangle', false],
    ['idle', 'ring', false], ['starting', 'ring', true],
  ])('%s draws %s at the lifeline end (pulse %s)', (statusKey, shape, pulse) => {
    expect(endMarkerSpec({ statusKey, shape, lifeline: life })).toEqual({ atMs: 123, shape, unread: false, pulse })
  })
  it('unread overlay only on idle and stopped', () => {
    for (const k of ['processing', 'paused', 'error', 'starting']) {
      expect(endMarkerSpec({ statusKey: k, shape: 'ring', unread: true, lifeline: life }).unread).toBe(false)
    }
    expect(endMarkerSpec({ statusKey: 'idle', shape: 'ring', unread: true, lifeline: life })).toMatchObject({ shape: 'ring', unread: true })
  })
  it('stopped: none, or the unread overlay alone at the last activity', () => {
    expect(endMarkerSpec({ statusKey: 'stopped', shape: 'square', lifeline: life })).toBeNull()
    expect(endMarkerSpec({ statusKey: 'stopped', shape: 'square', unread: true, lifeline: life }))
      .toEqual({ atMs: 123, shape: null, unread: true, pulse: false })
  })
  it('without a lifeline atMs is null (the caller falls back to now)', () => {
    expect(endMarkerSpec({ statusKey: 'idle', shape: 'ring' }).atMs).toBeNull()
    expect(endMarkerSpec({ statusKey: 'stopped', shape: 'square' })).toBeNull()
  })
})
