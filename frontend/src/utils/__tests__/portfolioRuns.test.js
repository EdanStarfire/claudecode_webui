import { describe, it, expect } from 'vitest'
import {
  buildRuns, chipText, chipTitle, currentRunStints, earlierRuns, isExpandable, mergeTicks, placeholderSpan, runAria, runLabel,
  runSegments, tickTooltip,
} from '@/utils/portfolioRuns'
import { DAY_MS, normalizeResets, normalizeSessionStints } from '@/utils/portfolioTimeline'
import { mergeWindow } from '@/utils/portfolioWindows'
import { getEventTypeBtnClass } from '@/utils/auditColors'

const NOW = 1_800_000_000_000
const d = (n) => NOW - n * DAY_MS
const reset = (atMs, run, extra = {}) => ({ atMs, kind: 'reset', source: 'owner', boundary: true, run, ...extra })
const auto = (atMs, source = 'queue') => ({ atMs, kind: 'reset', source, boundary: false, run: null })
const entry = (extra = {}) => ({
  createdMs: d(60), firstSeenMs: d(60), hasLifecycle: true, stints: [], history: {},
  resets: [reset(d(20), 2), reset(d(10), 3)], resetCount: 2, run: 3, runStartMs: d(10), ...extra,
})

describe('API normalisation (#2537)', () => {
  it('normalizes resets, run fields and defaults for an old Backend', () => {
    const e = normalizeSessionStints({
      resets: [{ at: 200, kind: 'reset', source: 'queue', boundary: false, run: null }, { at: 100, kind: 'clear', source: 'owner', boundary: true, run: 2 }],
      reset_count: 1, run: 2, run_started_at: 100, resets_truncated: true,
    })
    expect(e.resets.map((r) => [r.atMs, r.boundary, r.run, r.kind])).toEqual([[100000, true, 2, 'clear'], [200000, false, null, 'reset']])
    expect([e.resetCount, e.run, e.runStartMs, e.resetsTruncated]).toEqual([1, 2, 100000, true])
    const old = normalizeSessionStints({ stints: [] })
    expect([old.resets, old.resetCount, old.run, old.runStartMs, old.resetsTruncated]).toEqual([[], 0, 1, null, false])
  })
  it('run_started_at of a never-reset session is not a run start', () => {
    expect(normalizeSessionStints({ reset_count: 0, run: 1, run_started_at: 5 }).runStartMs).toBeNull()
  })
  it('drops malformed rows and sorts', () => {
    expect(normalizeResets([{ at: 'x' }, null, { at: 3 }, { at: 1 }]).map((r) => r.atMs)).toEqual([1000, 3000])
    expect(normalizeResets(undefined)).toEqual([])
  })
})

describe('runs', () => {
  it('builds the known runs with their spans', () => {
    const runs = buildRuns(entry())
    expect(runs).toEqual([
      { number: 1, startMs: d(60), endMs: d(20), current: false },
      { number: 2, startMs: d(20), endMs: d(10), current: false },
      { number: 3, startMs: d(10), endMs: null, current: true },
    ])
    expect(earlierRuns(entry()).map((r) => r.number)).toEqual([2, 1])
  })
  it('a run whose boundary is not loaded is not listed; a session without resets has no runs', () => {
    expect(buildRuns(entry({ resets: [reset(d(10), 3)] })).map((r) => r.number)).toEqual([3])
    expect(buildRuns(entry({ resetCount: 0, resets: [auto(d(5))], run: 1, runStartMs: null }))).toEqual([])
  })
  it('placeholder spans first record to the latest boundary and drops the part older than 90 days', () => {
    expect(placeholderSpan(entry(), NOW)).toEqual({ startMs: d(60), endMs: d(10) })
    expect(placeholderSpan(entry({ firstSeenMs: d(200) }), NOW)).toEqual({ startMs: d(90), endMs: d(10) })
    expect(placeholderSpan(entry({ resetCount: 0 }), NOW)).toBeNull()
    expect(placeholderSpan(entry({ runStartMs: d(100), firstSeenMs: d(200) }), NOW)).toBeNull() // wholly older than 90 d
  })
  it('segments are the earlier runs inside the placeholder; expandability follows the 90 day window', () => {
    const e = entry({ firstSeenMs: d(100), createdMs: d(100) })
    const segs = runSegments(e, NOW)
    expect(segs.map((s) => [s.run, s.expandable])).toEqual([[1, false], [2, true]])
    expect(segs[0].startMs).toBe(d(90))
    expect(isExpandable({ startMs: d(91), endMs: d(80) }, NOW)).toBe(false)
  })
  it('an automated reset never creates a run or a segment', () => {
    const e = entry({ resets: [auto(d(30)), reset(d(20), 2), auto(d(15), 'clear'), reset(d(10), 3)] })
    expect(buildRuns(e).map((r) => r.number)).toEqual([1, 2, 3])
    expect(runSegments(e, NOW)).toHaveLength(2)
  })
  it('current run stints hide anything that started before the run start', () => {
    const old = { type: 'processing', startMs: d(12), endMs: d(11) }
    const cur = { type: 'processing', startMs: d(9), endMs: d(8) }
    expect(currentRunStints(entry({ stints: [old, cur] }))).toEqual([cur])
    const same = [old, cur]
    expect(currentRunStints(entry({ stints: same, resetCount: 0 }))).toBe(same)
  })
})

describe('ticks, labels', () => {
  it('ticks closer than 1.5 px collapse with a count', () => {
    const resets = [reset(1000, 2), auto(1200), auto(10_000)]
    const ticks = mergeTicks(resets, 0.005) // 200 ms = 1 px: the first two merge, the third is 44 px away
    expect(ticks.map((t) => t.count)).toEqual([2, 1])
    expect(mergeTicks(resets, 0.05).map((t) => t.count)).toEqual([1, 1, 1])
    expect(ticks[0].boundary).toBe(true)
  })
  it('tooltip texts', () => {
    const fmt = (ms) => `T${ms}`
    expect(tickTooltip(mergeTicks([reset(5, 4)], 1)[0], { fmt })).toBe('Reset · run 4 starts T5')
    expect(tickTooltip(mergeTicks([auto(5)], 1)[0], { fmt })).toBe('Reset (queued) T5')
    expect(tickTooltip(mergeTicks([auto(5, 'clear')], 1)[0], { fmt })).toMatch(/cleared after a scheduled run/)
    expect(tickTooltip(mergeTicks([reset(5, 4), auto(5), auto(5)], 1)[0], { fmt })).toBe('3 resets, T5 (1 started a new run)')
  })
  it('run labels, aria, chip', () => {
    const r = { number: 3, startMs: new Date(2026, 10, 17).getTime(), endMs: new Date(2026, 11, 1).getTime() }
    expect(runLabel(r)).toBe('Run 3, Nov 17 to Dec 1')
    expect(runAria(r)).toBe('Run 3, Nov 17 to Dec 1, activate to show stints')
    expect(runAria(r, true)).toMatch(/activate to hide stints$/)
    expect(chipText(entry())).toBe('run 3')
    expect(chipTitle(entry({ firstSeenMs: d(100), createdMs: d(100) }), NOW)).toMatch(/2 earlier runs · 1 older than 90 days, not shown/)
  })
})

describe('window merge keeps resets of other windows', () => {
  it('local resets outside the incoming window survive, inside ones are replaced', () => {
    const local = new Map([['a', { ...entry(), resets: [reset(100, 2), reset(500, 3)] }]])
    const inc = new Map([['a', { ...entry(), resets: [reset(450, 3)], stints: [] }]])
    const out = mergeWindow(local, inc, { sinceMs: 400, untilMs: 600 }).get('a')
    expect(out.resets.map((r) => r.atMs)).toEqual([100, 450])
  })
})

describe('audit viewer colors', () => {
  it('reset has a button class, unknown types fall back', () => {
    expect(getEventTypeBtnClass('reset')).toBe('btn-dark')
    expect(getEventTypeBtnClass('whatever')).toBe('btn-outline-secondary')
  })
})

describe('turn panel header line', () => {
  it('shows the run and the reset date only for a reset session', async () => {
    const { runHeaderText } = await import('@/utils/portfolioRuns')
    const at = new Date(2026, 11, 1, 10).getTime()
    expect(runHeaderText({ resetCount: 2, run: 3, runStartMs: at })).toBe('Run 3 · since reset Dec 1')
    expect(runHeaderText({ resetCount: 0, run: 1, runStartMs: null })).toBe('')
    expect(runHeaderText(undefined)).toBe('')
  })
})
