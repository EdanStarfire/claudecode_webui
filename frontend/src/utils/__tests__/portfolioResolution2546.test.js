import { describe, it, expect } from 'vitest'
import {
  RESOLUTION_LADDER_MS, addCovered, blockedFor, coalesceStints, coverageFor, invalidateFrom, mergeWindow, missing,
  normalizeCoverage, resolutionFor, subtractCoverage,
} from '@/utils/portfolioWindows'
import {
  DAY_MS, MERGE_GAP_PX, applyTransition, mergeStints, normalizeSessionStints, stintSummary, stintTooltip,
} from '@/utils/portfolioTimeline'

const NOW = 1_800_000_000_000
const H = 3600_000
const st = (type, startMs, endMs, extra = {}) => ({ type, startMs, endMs, inferred: false, ...extra })
const entry = (stints) => ({ createdMs: 1, firstSeenMs: 1, hasLifecycle: true, stints, history: {} })

describe('resolutionFor (issue #2546)', () => {
  const px = (trackPx, spanMs) => trackPx / spanMs
  it('floors to the ladder; 0 below the first step', () => {
    expect(resolutionFor(px(1000, 3 * H))).toBe(0) // 3 h view: ~16 s per 1.5 px
    expect(resolutionFor(px(1000, 14 * DAY_MS))).toBe(1_800_000)
  })
  it('boundaries: exactly a step is allowed, just under is the step before', () => {
    const ppm = (limitMs) => MERGE_GAP_PX / limitMs
    for (const step of RESOLUTION_LADDER_MS.slice(1)) {
      expect(resolutionFor(ppm(step))).toBe(step)
      expect(resolutionFor(ppm(step - 1))).toBeLessThan(step)
    }
    expect(resolutionFor(ppm(10 * 24 * H))).toBe(14_400_000) // top of the ladder
  })
  it('is never coarser than the client merge gap at that zoom', () => {
    for (const span of [3 * H, DAY_MS, 7 * DAY_MS, 14 * DAY_MS, 42 * DAY_MS, 90 * DAY_MS]) {
      for (const track of [360, 600, 1000, 1600]) {
        const ppm = track / span
        expect(resolutionFor(ppm) * ppm).toBeLessThanOrEqual(MERGE_GAP_PX + 1e-9)
      }
    }
  })
  it('garbage scale = exact', () => {
    for (const v of [0, -1, NaN, Infinity, undefined]) expect(resolutionFor(v)).toBe(0)
  })
})

describe('coverage with resolution', () => {
  const iv = (a, b, res) => ({ from: NOW - a * DAY_MS, to: NOW - b * DAY_MS, res })
  it('neighbours merge only at the same res', () => {
    expect(normalizeCoverage([iv(10, 5, 0), iv(5, 0, 600_000)])).toHaveLength(2)
    expect(normalizeCoverage([iv(10, 5, 0), iv(5, 0, 0)])).toHaveLength(1)
  })
  it('a finer fetch serves a coarser need; a coarser one is a gap for a finer need', () => {
    const cov = [iv(10, 5, 600_000), iv(5, 0, 0)]
    const want = { from: NOW - 10 * DAY_MS, to: NOW - 0 }
    expect(missing(want, coverageFor(cov, 600_000), [], NOW)).toEqual([])
    expect(missing(want, coverageFor(cov, 0), [], NOW)).toHaveLength(1) // 10..5 d must be refetched
    expect(coverageFor(cov, 1_800_000)).toHaveLength(2) // zoom out: nothing to refetch
  })
  it('a finer window supersedes coarser coverage underneath it', () => {
    const c = addCovered([iv(10, 0, 600_000)], iv(6, 4, 0))
    expect(c.filter((x) => x.res === 600_000)).toHaveLength(2)
    expect(c.find((x) => x.res === 0)).toMatchObject({ from: NOW - 6 * DAY_MS, to: NOW - 4 * DAY_MS })
  })
  it('invalidateFrom and subtractCoverage keep res', () => {
    expect(invalidateFrom([iv(10, 0, 30_000)], NOW - 3 * DAY_MS)[0].res).toBe(30_000)
    const out = subtractCoverage([iv(10, 0, 30_000)], { from: NOW - 6 * DAY_MS, to: NOW - 4 * DAY_MS })
    expect(out).toHaveLength(2)
    expect(out.every((x) => x.res === 30_000)).toBe(true)
  })
  it('too-large ranges block a need only at equal or finer res', () => {
    const r = [{ from: 1, to: 2, res: 600_000 }]
    expect(blockedFor(r, 0)).toHaveLength(1)
    expect(blockedFor(r, 600_000)).toHaveLength(1)
    expect(blockedFor(r, 1_800_000)).toHaveLength(0)
  })
})

describe('mergeWindow clip rule (coarse hull crossing the window edge)', () => {
  it('fine incoming stints are not swallowed by a coarse hull; no hole remains', () => {
    // coarse hull 0..10 h (merged, res 2 h) crossing the window edge at 6 h; fine window [6 h, 12 h)
    const hull = st('processing', 0, 10 * H, { merged: true, count: 5, totalMs: 4 * H, res: 7_200_000 })
    const local = new Map([['a', entry([hull])]])
    const fine = [st('processing', 7 * H, 7.5 * H), st('processing', 9 * H, 9.2 * H)]
    const out = mergeWindow(local, new Map([['a', entry(fine)]]), { sinceMs: 6 * H, untilMs: 12 * H, res: 0 }).get('a').stints
    // the part before the window survives (clipped), the window holds exactly the fine stints
    expect(out[0]).toMatchObject({ startMs: 0, endMs: 6 * H, merged: true, count: 5 })
    expect(out.slice(1).map((s) => [s.startMs, s.endMs])).toEqual([[7 * H, 7.5 * H], [9 * H, 9.2 * H]])
  })
  it('the part after the window is kept too', () => {
    const hull = st('processing', 4 * H, 20 * H, { merged: true, count: 3, totalMs: H, res: 7_200_000 })
    const out = mergeWindow(new Map([['a', entry([hull])]]), new Map([['a', entry([])]]), { sinceMs: 6 * H, untilMs: 12 * H, res: 0 }).get('a').stints
    expect(out.map((s) => [s.startMs, s.endMs])).toEqual([[4 * H, 6 * H], [12 * H, 20 * H]])
  })
  it('same-or-finer local stints are untouched (existing behaviour)', () => {
    const a = st('processing', 0, 10 * H)
    const out = mergeWindow(new Map([['a', entry([a])]]), new Map([['a', entry([])]]), { sinceMs: 6 * H, untilMs: 12 * H, res: 0 }).get('a').stints
    expect(out).toEqual([a])
  })
  it('coalescing two hulls from adjacent windows counts the shared boundary stint once', () => {
    const a = st('processing', 0, 10 * H, { merged: true, count: 4, totalMs: 4 * H })
    const b = st('processing', 9 * H, 20 * H, { merged: true, count: 3, totalMs: 3 * H })
    const [m] = coalesceStints([a, b])
    expect(m).toMatchObject({ startMs: 0, endMs: 20 * H, count: 6, totalMs: 6 * H })
  })
})

describe('merged stints on the client', () => {
  it('normalizeSessionStints keeps count / total / open start and tags res', () => {
    const e = normalizeSessionStints({
      stints: [
        { type: 'processing', start: 10, end: 100, merged: true, count: 7, total_s: 50 },
        { type: 'paused', start: 200, end: null, merged: true, count: 2, total_s: 5, open_start: 250 },
        { type: 'error', start: 300, end: 301 },
      ],
    }, 600_000)
    expect(e.stints[0]).toMatchObject({ merged: true, count: 7, totalMs: 50_000, res: 600_000 })
    expect(e.stints[1]).toMatchObject({ endMs: null, count: 2, openStartMs: 250_000 })
    expect(e.stints[2].count).toBeUndefined()
    expect(normalizeSessionStints({ stints: [{ type: 'error', start: 1, end: 2 }] }).stints[0].res).toBeUndefined()
  })
  it('mergeStints sums member counts and totals, open hull ends at now', () => {
    const a = st('processing', 0, 10 * H, { merged: true, count: 12, totalMs: 4 * H })
    const b = st('processing', 10 * H + 10, null, { merged: true, count: 3, totalMs: H, openStartMs: 12 * H })
    const [m] = mergeStints([a, b], 1e-9, 14 * H)
    expect(m.count).toBe(15)
    expect(m.totalMs).toBe(4 * H + H + 2 * H)
    expect(m.endMs).toBeNull()
  })
  it('plain stints keep count 1 and span totals', () => {
    const [m] = mergeStints([st('processing', 0, 100)], 1)
    expect(m).toMatchObject({ count: 1, totalMs: 100 })
  })
  it('tooltip and summary use the summed counts', () => {
    const hull = { type: 'processing', count: 12, totalMs: 80 * 60_000, startMs: 0, endMs: H }
    expect(stintTooltip(hull)).toBe('12 processing stints, total 1h 20m')
    expect(stintSummary([st('processing', 0, 10, { count: 12, merged: true })], NOW)).toMatch(/12 stints in view/)
  })
  it('applyTransition closes an open merged stint and adds its open time to the total', () => {
    const open = st('processing', 0, null, { merged: true, count: 3, totalMs: 100, openStartMs: 500 })
    const next = applyTransition(entry([open]), { prevKey: 'processing', nextKey: 'paused', atMs: 800 })
    expect(next.stints[0]).toEqual(st('processing', 0, 800, { merged: true, count: 3, totalMs: 400 }))
    expect(next.stints[1]).toMatchObject({ type: 'paused', endMs: null })
  })
})
