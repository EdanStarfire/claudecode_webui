import { describe, it, expect } from 'vitest'
import {
  addCovered, bisect, coalesceStints, dropSlice, farthestSlice, floorOf, invalidateFrom, mergeWindow, missing, normalizeIntervals,
  planRequests, subtractIntervals, wantRange, MAX_PIECE_MS,
} from '@/utils/portfolioWindows'
import { DAY_MS, HOUR_MS } from '@/utils/portfolioTimeline'

const NOW = 1_800_000_000_000
const d = (n) => NOW - n * DAY_MS
const iv = (a, b) => ({ from: d(a), to: d(b) })
const st = (type, startMs, endMs) => ({ type, startMs, endMs, inferred: false })
const entry = (stints, extra = {}) => ({ createdMs: 1, firstSeenMs: 1, hasLifecycle: true, stints, history: { coverage: 'complete' }, ...extra })

describe('coverage', () => {
  it('adds, merges touching intervals and bridges rounding gaps (60 s)', () => {
    let c = addCovered([], iv(10, 5))
    c = addCovered(c, { from: d(5) + 30000, to: d(0) })
    expect(c).toEqual([{ from: d(10), to: d(0), res: 0 }])
    expect(addCovered(c, iv(30, 20))).toHaveLength(2)
  })
  it('missing = want minus coverage minus blocked, ignoring rounding crumbs', () => {
    const cov = [iv(17, 0)]
    expect(missing(iv(40, 0), cov)).toEqual([iv(40, 17)])
    expect(missing(iv(17, 0), cov)).toEqual([])
    expect(missing(iv(40, 0), cov, [iv(40, 30)])).toEqual([iv(30, 17)])
    expect(missing({ from: d(17) - 30000, to: d(0) }, cov)).toEqual([])
  })
  it('a short trailing live-edge gap is covered; a longer one is missing', () => {
    const cov = [{ from: d(17), to: NOW - 5 * 60000 }]
    expect(missing({ from: d(17), to: NOW }, cov, [], NOW)).toEqual([])
    expect(missing({ from: d(17), to: NOW }, [{ from: d(17), to: NOW - 3 * HOUR_MS }], [], NOW)).toHaveLength(1)
  })
  it('invalidateFrom drops recent coverage only; invalidateAll via empty', () => {
    expect(invalidateFrom([iv(40, 0)], d(1))).toEqual([{ from: d(40), to: d(1) }])
    expect(invalidateFrom([iv(3, 0)], d(5))).toEqual([])
    expect(normalizeIntervals([iv(3, 1), iv(5, 2)])).toEqual([iv(5, 1)])
  })
  it('subtractIntervals splits around covers', () => {
    expect(subtractIntervals(iv(10, 0), [iv(8, 6)])).toEqual([iv(10, 8), iv(6, 0)])
  })
})

describe('wantRange', () => {
  const visible = { leftMs: d(14), rightMs: NOW }
  it('adds 25 % (at least one day) each side and clips to now', () => {
    const w = wantRange(visible, NOW)
    expect(w.from).toBeCloseTo(d(14) - 3.5 * DAY_MS)
    expect(w.to).toBe(NOW)
    const day = wantRange({ leftMs: d(1), rightMs: d(0.5) }, NOW)
    expect(day.from).toBeCloseTo(d(2))
    expect(day.to).toBe(NOW)
  })
  it('clips to 90 days and to the floor, null when nothing remains', () => {
    expect(wantRange({ leftMs: d(89), rightMs: d(80) }, NOW).from).toBe(d(90))
    expect(wantRange(visible, NOW, d(10)).from).toBe(d(10))
    expect(wantRange({ leftMs: d(60), rightMs: d(50) }, NOW, d(10))).toBeNull()
  })
  it('floorOf = earliest created / first seen minus a day', () => {
    expect(floorOf([{ createdMs: d(5), firstSeenMs: null }, { createdMs: d(3), firstSeenMs: d(8) }])).toBe(d(9))
    expect(floorOf([])).toBe(-Infinity)
  })
})

describe('planRequests', () => {
  it('grows small gaps to >= 7 days toward the pan direction inside the bounds', () => {
    const older = planRequests([iv(20, 19)], { direction: 'older', minMs: d(90), maxMs: NOW })
    expect(older).toEqual([iv(26, 19)])
    const newer = planRequests([iv(20, 19)], { direction: 'newer', minMs: d(90), maxMs: NOW })
    expect(newer).toEqual([iv(20, 13)])
    expect(planRequests([iv(20, 19)], { direction: 'older', minMs: d(21), maxMs: NOW })).toEqual([iv(21, 19)])
  })
  it('splits into pieces <= 30 days: All from a 17-day base is three requests, nearest first', () => {
    const gaps = missing(iv(90, 0), [iv(17.5, 0)])
    const plan = planRequests(gaps, { coverage: [iv(17.5, 0)], minMs: d(90), maxMs: NOW, centerMs: d(30) })
    expect(plan).toHaveLength(3)
    for (const p of plan) expect(p.to - p.from).toBeLessThanOrEqual(MAX_PIECE_MS)
    const sorted = [...plan].sort((a, b) => a.from - b.from)
    expect(sorted[0].from).toBe(d(90))
    expect(plan[0].from).toBeLessThanOrEqual(d(30))
  })
  it('does not re-request covered or blocked time after growing', () => {
    const plan = planRequests([iv(20, 19)], { coverage: [iv(24, 21)], blocked: [iv(22.5, 22)], minMs: d(90), maxMs: NOW })
    for (const p of plan) {
      expect(subtractIntervals(p, [iv(24, 21), iv(22.5, 22)])).toEqual([p])
    }
  })
  it('bisect gives the newest half first', () => {
    const [newest, oldest] = bisect(iv(10, 0))
    expect(newest.to).toBe(d(0))
    expect(oldest.to).toBe(newest.from)
  })
})

describe('mergeWindow', () => {
  const win = { sinceMs: 1000, untilMs: 2000 }
  const inc = (map) => new Map(Object.entries(map))
  it('incoming stints replace the window, local stints outside are kept', () => {
    const local = new Map([['a', entry([st('paused', 500, 600), st('paused', 1200, 1300), st('error', 2500, 2600)])]])
    const out = mergeWindow(local, inc({ a: entry([st('processing', 1500, 1600)]) }), win)
    expect(out.get('a').stints.map((s) => [s.type, s.startMs])).toEqual([['paused', 500], ['processing', 1500], ['error', 2500]])
  })
  it('boundary-crossing duplicates collapse by type:startMs, newest fetch wins', () => {
    const local = new Map([['a', entry([st('paused', 900, 1100)])]])
    const out = mergeWindow(local, inc({ a: entry([st('paused', 900, 1500)]) }), win)
    expect(out.get('a').stints).toEqual([st('paused', 900, 1500)])
  })
  it('overlapping and touching same-type stints coalesce (backfill merged across windows)', () => {
    const local = new Map([['a', entry([st('processing', 100, 900)])]])
    const out = mergeWindow(local, inc({ a: entry([st('processing', 800, 1200)]) }), win)
    expect(out.get('a').stints).toEqual([st('processing', 100, 1200)])
    expect(coalesceStints([st('paused', 0, 10), st('paused', 10, 20), st('error', 5, 6)]).map((s) => [s.type, s.endMs])).toEqual([['paused', 20], ['error', 6]])
    expect(coalesceStints([st('paused', 0, null), st('paused', 5, 9)])[0].endMs).toBeNull()
  })
  it('overlay-touched sessions keep their local stint for the same key and any stint from the send time', () => {
    const local = new Map([['a', entry([st('paused', 1200, null), st('processing', 1800, null)])]])
    const out = mergeWindow(local, inc({ a: entry([st('paused', 1200, 1400)]) }), { ...win, touched: new Set(['a']), protectFromMs: 1700 })
    expect(out.get('a').stints).toEqual([st('paused', 1200, null), st('processing', 1800, null)])
    const plain = mergeWindow(local, inc({ a: entry([st('paused', 1200, 1400)]) }), win)
    expect(plain.get('a').stints).toEqual([st('paused', 1200, 1400)])
  })
  it('metadata comes from the newest response; deleted sessions are dropped, overlay-created ones stay', () => {
    const local = new Map([
      ['a', entry([], { history: { coverage: 'partial' } })],
      ['gone', entry([st('paused', 1, 2)])],
      ['live', { ...entry([st('processing', 5, null)]), overlay: true }],
    ])
    const out = mergeWindow(local, inc({ a: entry([], { history: { coverage: 'complete' } }) }), win)
    expect(out.get('a').history.coverage).toBe('complete')
    expect(out.has('gone')).toBe(false)
    expect(out.has('live')).toBe(true)
  })
})

describe('memory cap helpers', () => {
  it('dropSlice removes stints starting in the slice; farthestSlice cuts from the far end of coverage', () => {
    const m = new Map([['a', entry([st('paused', 10, 20), st('paused', 50, 60)])]])
    expect(dropSlice(m, { from: 0, to: 30 }).get('a').stints).toEqual([st('paused', 50, 60)])
    const slice = farthestSlice([iv(60, 0)], iv(10, 0), 7 * DAY_MS)
    expect(slice).toEqual({ from: d(60), to: d(53) })
    expect(farthestSlice([iv(10, 0)], iv(10, 0))).toBeNull()
  })
})
