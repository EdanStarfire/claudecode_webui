// Portfolio runs and resets (issue #2537). Pure: every time is epoch ms. A RUN is the span between two
// OWNER resets (REST: modal, batch, API: `boundary: true`); queue / schedule / clear resets are ticks only.
// Run numbers come from the server (rows are never stored with one): the run that starts at a boundary
// reset is the number of boundary resets up to and including it, plus one.

import { DAY_MS, MERGE_GAP_PX, formatStamp } from './portfolioTimeline'

export const RUN_WINDOW_MS = 90 * DAY_MS
// Issue #2537 D7: expanded runs per session / per page (the shared stint cap also applies).
export const MAX_EXPANDED_PER_SESSION = 3
export const MAX_EXPANDED_PER_PAGE = 6

const finite = (v) => typeof v === 'number' && Number.isFinite(v)
const dayLabel = (ms) => formatStamp(ms).replace(/ \d\d:\d\d$/, '')

/** The entry's run bookkeeping with old-Backend defaults (no resets, run 1). */
export function runFields(entry) {
  return {
    resets: entry?.resets ?? [],
    resetCount: entry?.resetCount ?? 0,
    run: entry?.run ?? 1,
    runStartMs: entry?.runStartMs ?? null,
  }
}

/** The session has at least one run before the current one. */
export const hasEarlierRuns = (entry) => (entry?.resetCount ?? 0) > 0

/**
 * Stints of the current run: with a known run start, anything that began before it belongs to an earlier
 * run (the API already clips for `runs=current`; this only matters right after a live reset).
 */
export function currentRunStints(entry) {
  const list = entry?.stints ?? []
  const start = entry?.runStartMs
  if (!finite(start) || !(entry?.resetCount > 0)) return list
  return list.some((s) => s.startMs < start) ? list.filter((s) => s.startMs >= start) : list
}

/**
 * Runs known from the loaded resets, ascending: `{number, startMs, endMs, current}`. Run 1 starts at the
 * first record; run N starts at the boundary reset that carries `run: N`; it ends at the boundary that
 * starts the next run. A run whose start or end is not loaded (older than the loaded windows, or cut by the
 * per-session reset cap) is not listed. The current run (`entry.run`) has `endMs: null`.
 */
export function buildRuns(entry) {
  if (!entry || !hasEarlierRuns(entry)) return []
  const starts = new Map()
  for (const r of entry.resets ?? []) if (r.boundary && r.run != null) starts.set(r.run, r.atMs)
  const first = entry.firstSeenMs ?? entry.createdMs
  if (finite(first)) starts.set(1, first)
  const out = []
  for (let n = 1; n <= entry.run; n++) {
    const startMs = starts.get(n)
    if (!finite(startMs)) continue
    if (n === entry.run) { out.push({ number: n, startMs, endMs: null, current: true }); continue }
    const endMs = starts.get(n + 1)
    if (finite(endMs)) out.push({ number: n, startMs, endMs, current: false })
  }
  return out
}

/** Earlier runs only, newest first (the chip menu order). */
export const earlierRuns = (entry) => buildRuns(entry).filter((r) => !r.current).reverse()

/** A run can be expanded only when it lies wholly inside the 90 day window (D7). */
export const isExpandable = (run, nowMs) => finite(run?.startMs) && finite(run?.endMs) && run.startMs >= nowMs - RUN_WINDOW_MS

/**
 * The grey placeholder of everything before the current run: first record -> the latest boundary, with the
 * older-than-90-days part dropped (summarised in the chip, never drawn). Null without a boundary.
 */
export function placeholderSpan(entry, nowMs) {
  if (!entry || !hasEarlierRuns(entry) || !finite(entry.runStartMs)) return null
  const first = entry.firstSeenMs ?? entry.createdMs
  if (!finite(first)) return null
  const startMs = Math.max(first, nowMs - RUN_WINDOW_MS)
  return entry.runStartMs > startMs ? { startMs, endMs: entry.runStartMs } : null
}

/** Segments of the placeholder between boundary ticks, one per drawable earlier run: `{run, startMs, endMs}`. */
export function runSegments(entry, nowMs) {
  const span = placeholderSpan(entry, nowMs)
  if (!span) return []
  return earlierRuns(entry)
    .map((r) => ({ run: r.number, startMs: Math.max(r.startMs, span.startMs), endMs: Math.min(r.endMs, span.endMs), expandable: isExpandable(r, nowMs) }))
    .filter((s) => s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs)
}

/** Ticks closer than `gapPx` collapse into one with a count. */
export function mergeTicks(resets, pxPerMs, gapPx = MERGE_GAP_PX) {
  const out = []
  for (const r of resets) {
    const last = out[out.length - 1]
    if (last && (r.atMs - last.lastMs) * pxPerMs < gapPx) {
      last.count += 1
      last.lastMs = r.atMs
      last.items.push(r)
      if (r.boundary) { last.boundary = true; last.run = r.run }
    } else {
      out.push({ atMs: r.atMs, lastMs: r.atMs, count: 1, boundary: r.boundary, run: r.run, items: [r] })
    }
  }
  return out
}

/** Tooltip text of a (merged) tick. */
export function tickTooltip(tick, { fmt = formatStamp } = {}) {
  if (tick.count > 1) {
    const runs = tick.items.filter((r) => r.boundary).length
    return `${tick.count} resets, ${fmt(tick.atMs)}${runs ? ` (${runs} started a new run)` : ''}`
  }
  const r = tick.items[0]
  if (r.boundary) return `Reset · run ${r.run} starts ${fmt(r.atMs)}`
  return `Reset (${r.source === 'clear' ? 'cleared after a scheduled run' : 'queued'}) ${fmt(r.atMs)}`
}

/** "Run 3, Nov 17 to Dec 1" */
export function runLabel(run) {
  return `Run ${run.number}, ${dayLabel(run.startMs)} to ${dayLabel(run.endMs)}`
}

/** Accessible name of a placeholder segment button. */
export function runAria(run, expanded = false) {
  return `${runLabel(run)}, activate to ${expanded ? 'hide' : 'show'} stints`
}

/** Chip text: "run 3" (the current run number). */
export const chipText = (entry) => `run ${entry?.run ?? 1}`

/** Chip tooltip: current run since, earlier runs, runs older than 90 days that are not shown. */
export function chipTitle(entry, nowMs) {
  const earlier = entry?.resetCount ?? 0
  const lines = [`Current run ${entry?.run ?? 1} since ${finite(entry?.runStartMs) ? formatStamp(entry.runStartMs) : 'the first record'}`]
  lines.push(`${earlier} earlier ${earlier === 1 ? 'run' : 'runs'}`)
  const old = earlierRuns(entry).filter((r) => !isExpandable(r, nowMs)).length
  if (old) lines.push(`${old} older than 90 days, not shown`)
  return lines.join(' · ')
}

/** Turn panel header line: "Run 3 · since reset Dec 1" for a session with an owner reset, else ''. */
export function runHeaderText(entry) {
  if (!hasEarlierRuns(entry) || !finite(entry.runStartMs)) return ''
  return `Run ${entry.run} · since reset ${dayLabel(entry.runStartMs)}`
}

const yearOf = (ms) => new Date(ms).getFullYear()

/** "Dec 1 – Dec 15" for a run row (the year is added to an end that is not in the current year). */
export function formatRunRange(startedMs, endedMs, nowMs = Date.now()) {
  const withYear = (ms) => (yearOf(ms) !== yearOf(nowMs) ? `${dayLabel(ms)}, ${yearOf(ms)}` : dayLabel(ms))
  if (!finite(endedMs)) return finite(startedMs) ? `since ${withYear(startedMs)}` : ''
  return finite(startedMs) ? `${withYear(startedMs)} – ${withYear(endedMs)}` : `until ${withYear(endedMs)}`
}

/** Banner text of an archived run in the turn panel: "Run 4 · archived · Dec 1 to Dec 15". */
export function archivedBanner(run, nowMs = Date.now()) {
  const label = run?.number != null ? `Run ${run.number}` : 'Earlier run'
  const range = formatRunRange(run?.startedMs, run?.endedMs, nowMs).replace(' – ', ' to ')
  return `${label} · archived${range ? ` · ${range}` : ''}`
}
