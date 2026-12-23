import { describe, it, expect } from 'vitest'
import {
  createScale, buildTrackScale, visibleRange, clipSegment, mergeStints, drawRects, unionStints,
  applyTransition, buildLifeline, axisTicks, stintTooltip, formatSpan, normalizeSessionStints,
  computeOffsetMs, openStintStart, TICK_LADDER, selectTick, unionPieces, mergePieces, TRACK_END_INSET_PX, TRACK_METRICS,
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

describe('axisTicks (adaptive ladder, issue #2438)', () => {
  const withTZ = (tz, fn) => {
    const prev = process.env.TZ
    process.env.TZ = tz
    try { fn() } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev }
  }
  const viewScale = (nowMs, spanMs, trackPx = 1000) => createScale({
    originMs: nowMs - spanMs, endMs: nowMs + 16 / ((trackPx - 16) / spanMs), pxPerMs: (trackPx - 16) / spanMs, widthPx: trackPx,
  })

  it('selectTick picks the smallest step with at least 78 px (77 vs 78)', () => {
    for (const e of TICK_LADDER.slice(0, -1)) {
      expect(selectTick(77.9 / e.ms).ms).toBeGreaterThan(e.ms)
      expect(selectTick(78 / e.ms).id).toBe(e.id)
    }
    expect(selectTick(1e-12).id).toBe('1mo')
  })

  it('14 days at 1000 px is the 2-day step with "Dec 14" date labels on even local days, bold', () => {
    withTZ('UTC', () => {
      const ticks = axisTicks(viewScale(NOW, 14 * DAY_MS), NOW)
      expect(ticks[0].step).toBe('2d')
      expect(ticks[0].label).toMatch(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}$/)
      expect(ticks.every((t) => new Date(t.t).getHours() === 0 && t.strong)).toBe(true)
      for (const t of ticks) expect(Math.floor(t.t / DAY_MS) % 2).toBe(0)
    })
  })

  it('hour steps are aligned to local hours; the midnight tick is a bold day label', () => {
    withTZ('UTC', () => {
      const ticks = axisTicks(viewScale(NOW, 12 * HOUR_MS), NOW)
      expect(ticks[0].step).toBe('1h')
      for (const t of ticks) expect(new Date(t.t).getMinutes()).toBe(0)
      const h6 = axisTicks(viewScale(NOW, 3 * DAY_MS, 500), NOW).filter((t) => t.step === '6h' || t.step === '12h')
      for (const t of h6) expect(new Date(t.t).getHours() % (t.step === '6h' ? 6 : 12)).toBe(0)
      const mid = axisTicks(viewScale(NOW, 3 * DAY_MS, 800), NOW).find((t) => new Date(t.t).getHours() === 0)
      expect(mid.label).toMatch(/^[A-Z][a-z]{2} \d+$/)
      expect(mid.strong).toBe(true)
      expect(axisTicks(viewScale(NOW, 12 * HOUR_MS), NOW).find((t) => /^\d\d:00$/.test(t.label)).strong).toBe(false)
    })
  })

  it('week and 2-week steps fall on Mondays (2 w: every second), month on the 1st with Jan 2027', () => {
    withTZ('UTC', () => {
      const w = axisTicks(viewScale(NOW, 42 * DAY_MS, 600), NOW)
      expect(w[0].step).toBe('1w')
      expect(w.every((t) => new Date(t.t).getDay() === 1)).toBe(true)
      expect(w[0].label).toMatch(/^[A-Z][a-z]{2} \d+$/)
      const w2 = axisTicks(viewScale(NOW, 90 * DAY_MS, 600), NOW)
      expect(w2[0].step).toBe('2w')
      expect(w2.every((t) => new Date(t.t).getDay() === 1)).toBe(true)
      for (let i = 1; i < w2.length; i++) expect((w2[i].t - w2[i - 1].t) / DAY_MS).toBe(14)
      const mo = axisTicks(viewScale(Date.UTC(2027, 1, 10), 90 * DAY_MS, 150), Date.UTC(2027, 1, 10))
      expect(mo[0].step).toBe('1mo')
      expect(mo.every((t) => new Date(t.t).getDate() === 1)).toBe(true)
      expect(mo.map((t) => t.label)).toContain('Jan 2027')
      expect(mo.map((t) => t.label)).toContain('Dec')
    })
  })

  it('DST: spring-forward skips the missing hour, fall-back yields the repeated hour twice, 23/25 h days stay on midnight', () => {
    withTZ('America/New_York', () => {
      const spring = new Date(2026, 2, 8, 12).getTime()
      const hs = axisTicks(viewScale(spring, 12 * HOUR_MS), spring).filter((t) => t.step === '1h')
      const hours = hs.map((t) => new Date(t.t).getHours())
      expect(hours).not.toContain(2)
      expect(hours).toContain(1)
      expect(hours).toContain(3)
      const fall = new Date(2026, 10, 1, 6).getTime()
      const fs = axisTicks(viewScale(fall, 12 * HOUR_MS), fall).filter((t) => t.step === '1h')
      expect(fs.filter((t) => new Date(t.t).getHours() === 1)).toHaveLength(2)
      const now = new Date(2026, 2, 12, 12, 0).getTime()
      const days = axisTicks(viewScale(now, 14 * DAY_MS, 2000), now)
      expect(days[0].step).toBe('1d')
      for (const t of days) expect([new Date(t.t).getHours(), new Date(t.t).getMinutes()]).toEqual([0, 0])
      expect(days.slice(1).map((t, i) => (t.t - days[i].t) / HOUR_MS)).toContain(23)
    })
  })

  it('a label whose box overlaps the "Now" label is dropped; nothing is dropped with now off-screen', () => {
    withTZ('UTC', () => {
      const now = Math.floor(NOW / DAY_MS) % 2 === 0 ? NOW : NOW - DAY_MS // a 2-day tick lies 12 h before now
      const scale = viewScale(now, 14 * DAY_MS)
      const ticks = axisTicks(scale, now)
      const nowX = scale.x(now)
      for (const t of ticks) {
        const overlap = t.x + 3 < nowX + 20 && t.x + 3 + t.label.length * (t.strong ? 7.8 : 6.4) > nowX - 20
        if (t.x + 3 >= 0) expect(t.showLabel).toBe(!overlap)
      }
      expect(ticks.some((t) => !t.showLabel)).toBe(true)
      const away = axisTicks(viewScale(NOW - 30 * DAY_MS, 14 * DAY_MS), NOW)
      expect(away.every((t) => t.showLabel)).toBe(true)
    })
  })

  it('a shown label never reaches the real Now box at any time of day (bold labels are ~7.7 px per character, issue #2487)', () => {
    // Measured widths (Chromium, system-ui 11 px): bold 7.0-7.7 px per character, regular 6.3-7.1, "Now" bold 27 px.
    const REAL_BOLD = 7.7
    const REAL_REGULAR = 6.4
    const NOW_HALF = 13.5
    withTZ('UTC', () => {
      for (const [spanDays, trackPx] of [[14, 1000], [7, 1000], [14, 374], [3, 600], [42, 600], [1, 1000]]) {
        for (let min = 0; min < 24 * 60; min += 7) {
          const now = Date.UTC(2026, 11, 20, 0, 0) + min * 60000
          const scale = viewScale(now, spanDays * DAY_MS, trackPx)
          const nowX = scale.x(now)
          for (const t of axisTicks(scale, now)) {
            if (!t.showLabel) continue
            const right = t.x + 3 + t.label.length * (t.strong ? REAL_BOLD : REAL_REGULAR)
            const apart = right <= nowX - NOW_HALF - 4 || t.x + 3 >= nowX + NOW_HALF + 4
            expect(apart, `span ${spanDays} d, ${trackPx} px, minute ${min}, label ${t.label}`).toBe(true)
          }
        }
      }
    })
  })

  // issue #2505: sticky Session column
  it('a label starting left of the visible edge is dropped, one at or right of it stays', () => {
    withTZ('UTC', () => {
      const scale = viewScale(NOW, 14 * DAY_MS, 1000)
      for (const edge of [0, 40, 120, 300]) {
        const ticks = axisTicks(scale, NOW, { visibleFromPx: edge })
        for (const t of ticks) if (t.x + 3 < edge) expect(t.showLabel, `${t.label} at ${t.x}, edge ${edge}`).toBe(false)
        expect(ticks.some((t) => t.showLabel && t.x + 3 >= edge)).toBe(true)
      }
    })
  })

  it('sweep: no shown label starts under the sticky column for any scroll offset, span and time of day', () => {
    withTZ('UTC', () => {
      for (const [spanDays, trackPx] of [[14, 374], [14, 700], [7, 600], [3, 600], [42, 600], [1, 1000]]) {
        for (let min = 0; min < 24 * 60; min += 37) {
          const now = Date.UTC(2026, 11, 21, 0, 0) + min * 60000
          const scale = viewScale(now, spanDays * DAY_MS, trackPx)
          for (let edge = 0; edge <= 200; edge += 9) {
            const toEdge = trackPx - edge * 2
            for (const t of axisTicks(scale, now, { visibleFromPx: edge, visibleToPx: toEdge })) {
              if (!t.showLabel) continue
              const w = t.label.length * (t.strong ? 7.8 : 6.4)
              const where = `span ${spanDays} d, ${trackPx} px, minute ${min}, edge ${edge}-${toEdge}, ${t.label}`
              expect(t.x + 3 >= edge, where).toBe(true)
              expect(t.x + 3 + w <= toEdge, where).toBe(true)
            }
          }
        }
      }
    })
  })

  it('default edge 0 keeps labels that start inside the cell', () => {
    withTZ('UTC', () => {
      const scale = viewScale(NOW, 14 * DAY_MS, 1000)
      expect(axisTicks(scale, NOW).every((t) => t.x + 3 >= 0 || !t.showLabel)).toBe(true)
    })
  })
})

describe('unionPieces / mergePieces (issue #2438)', () => {
  it('equal unionStints and are scale independent', () => {
    const lists = [[st('processing', 0, 100), st('paused', 50, 80)], [st('error', 90, 120), st('processing', 200, null)]]
    const pieces = unionPieces(lists, 300)
    expect(pieces).toEqual(unionPieces(lists, 300))
    for (const px of [0.001, 0.1, 5]) expect(mergePieces(pieces, px, 300)).toEqual(unionStints(lists, px, 300))
    expect(unionPieces([], 1)).toEqual([])
  })
  it('the O(n log n) sweep equals the brute-force union (types and intervals) on random data', () => {
    const PRI = { processing: 1, paused: 2, error: 3 }
    const brute = (lists, now) => {
      const all = []
      for (const l of lists) for (const x of l) { const e = x.endMs === null ? now : x.endMs; if (e >= x.startMs) all.push({ ...x, endMs: e }) }
      const bounds = [...new Set(all.flatMap((x) => [x.startMs, x.endMs]))].sort((a, b) => a - b)
      const out = []
      for (let i = 0; i < bounds.length - 1; i++) {
        let top = null
        for (const x of all) if (x.startMs <= bounds[i] && x.endMs >= bounds[i + 1] && (!top || PRI[x.type] > PRI[top.type])) top = x
        if (top) out.push({ type: top.type, startMs: bounds[i], endMs: bounds[i + 1] })
      }
      return out
    }
    let seed = 7
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
    for (let round = 0; round < 30; round++) {
      const lists = Array.from({ length: 4 }, () => Array.from({ length: 8 }, () => {
        const a = Math.floor(rnd() * 100)
        return st(['processing', 'paused', 'error'][Math.floor(rnd() * 3)], a, rnd() < 0.15 ? null : a + Math.floor(rnd() * 30))
      }))
      const got = unionPieces(lists, 120).map(({ type, startMs, endMs }) => ({ type, startMs, endMs }))
      // zero-length stints only add a split point to the brute-force result: compare after joining touching pieces
      const join = (ps) => ps.reduce((acc, p) => {
        const last = acc[acc.length - 1]
        if (last && last.type === p.type && last.endMs === p.startMs) last.endMs = p.endMs
        else acc.push({ ...p })
        return acc
      }, [])
      expect(join(got)).toEqual(join(brute(lists, 120)))
    }
  })
  it('drawRects culls stints outside the range before merging and keeps a tiny open stint at the now line', () => {
    const scale = createScale({ originMs: 0, endMs: 1000, pxPerMs: 1, widthPx: 1000 })
    const many = Array.from({ length: 50 }, (_, i) => st('paused', i * 10, i * 10 + 5))
    const rects = drawRects(many, scale, 1000, { fromMs: 200, toMs: 300 })
    expect(rects.length).toBeGreaterThan(0)
    expect(rects.every((r) => r.x >= 190 && r.x <= 310)).toBe(true)
    const open = drawRects([st('processing', 999.9, null)], scale, 1000)[0]
    expect(open.x + open.w).toBeLessThanOrEqual(scale.x(1000) + 0.01)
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
