// Portfolio windowed stint loading (issue #2438, P5). Pure interval arithmetic and the window merge;
// the store owns the queue and the requests. All times are epoch ms; an interval is {from, to}.

import { DAY_MS, MERGE_GAP_PX, MIN_MS } from './portfolioTimeline'

export const MAX_WINDOW_MS = 90 * DAY_MS
export const MAX_PIECE_MS = 30 * DAY_MS
export const MIN_GROW_MS = 7 * DAY_MS
export const MIN_BISECT_MS = DAY_MS
export const ROUND_TOLERANCE_MS = 60 * 1000
export const LIVE_EDGE_SLACK_MS = 10 * MIN_MS
export const MAX_LOADED_STINTS = 75000

// Issue #2546: the server merges stints closer than `resolution_ms`. The client only ever asks for a
// ladder step that is <= the 1.5 px merge gap of the zoom it was chosen for, so server merging is never
// coarser than the client's own merge at that zoom or any coarser one. 0 = exact.
export const RESOLUTION_LADDER_MS = [0, 30_000, 120_000, 600_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000]

/** Largest ladder step <= mergeGapPx / pxPerMs (floor; 0 below the first step or for a bad scale). */
export function resolutionFor(pxPerMs, mergeGapPx = MERGE_GAP_PX) {
  if (!(pxPerMs > 0) || !Number.isFinite(pxPerMs)) return 0
  const limit = mergeGapPx / pxPerMs
  let res = 0
  for (const step of RESOLUTION_LADDER_MS) if (step <= limit) res = step
  return res
}

// ---- intervals ----------------------------------------------------------------------------------

/** Sort + merge touching / overlapping intervals (gaps <= tolerance are bridged). */
export function normalizeIntervals(list, tol = ROUND_TOLERANCE_MS) {
  const sorted = list.filter((i) => i.to > i.from).map((i) => ({ from: i.from, to: i.to })).sort((a, b) => a.from - b.from)
  const out = []
  for (const i of sorted) {
    const last = out[out.length - 1]
    if (last && i.from <= last.to + tol) last.to = Math.max(last.to, i.to)
    else out.push(i)
  }
  return out
}

/**
 * Coverage = fetched windows `{from, to, res}` (res = resolution_ms they were fetched at, 0 = exact).
 * Neighbours merge only at the same res; a missing res counts as 0.
 */
export function normalizeCoverage(list, tol = ROUND_TOLERANCE_MS) {
  const sorted = list.filter((i) => i.to > i.from).map((i) => ({ from: i.from, to: i.to, res: i.res ?? 0 })).sort((a, b) => a.from - b.from)
  const out = []
  const lastByRes = new Map()
  for (const i of sorted) {
    const last = lastByRes.get(i.res)
    if (last && i.from <= last.to + tol) last.to = Math.max(last.to, i.to)
    else { lastByRes.set(i.res, i); out.push(i) }
  }
  return out.sort((a, b) => a.from - b.from || a.res - b.res)
}

export function addCovered(coverage, interval) {
  const res = interval.res ?? 0
  // Coarser entries are superseded where the new (finer or equal) window now covers them.
  const kept = coverage.flatMap((c) => ((c.res ?? 0) > res ? subtractIntervals(c, [interval], 0).map((p) => ({ ...p, res: c.res })) : [c]))
  return normalizeCoverage([...kept, { ...interval, res }])
}

/** Windows adequate for a need of `res`: a finer (or equal) fetch serves any coarser need. */
export const coverageFor = (coverage, res = 0) => coverage.filter((c) => (c.res ?? 0) <= res)

/** Ranges that are still too large for a need of `res`: only an entry fetched at a coarser-or-equal res blocks it. */
export const blockedFor = (ranges, res = 0) => ranges.filter((r) => (r.res ?? 0) >= res)

/** Coverage minus a time slice, keeping each entry's res. */
export function subtractCoverage(coverage, slice) {
  return normalizeCoverage(coverage.flatMap((c) => subtractIntervals(c, [slice], 0).map((p) => ({ ...p, res: c.res ?? 0 }))), 0)
}

/** `want` minus every interval of `covers` (all sorted + disjoint after normalising), as gaps. */
export function subtractIntervals(want, covers, tol = ROUND_TOLERANCE_MS) {
  const gaps = []
  let cursor = want.from
  for (const c of normalizeIntervals(covers, 0)) {
    if (c.to <= cursor) continue
    if (c.from >= want.to) break
    if (c.from - cursor > tol) gaps.push({ from: cursor, to: c.from })
    cursor = Math.max(cursor, c.to)
  }
  if (want.to - cursor > tol) gaps.push({ from: cursor, to: want.to })
  return gaps
}

/** Everything fetched at or after `ms` is no longer trusted (events may have been missed). */
export function invalidateFrom(coverage, ms) {
  const out = []
  for (const c of coverage) {
    if (c.from >= ms) continue
    out.push({ ...c, to: Math.min(c.to, ms) })
  }
  return out.filter((c) => c.to > c.from)
}

export const invalidateAll = () => []

/**
 * Gaps of `want` that are neither covered nor blocked. A trailing gap shorter than the live-edge slack
 * is ignored (time after the last fetch's `until` counts as covered; the overlay and `reconcile` own it).
 */
export function missing(want, coverage, blocked = [], nowMs = Infinity) {
  if (!want || want.to <= want.from) return []
  const gaps = subtractIntervals(want, [...coverage, ...blocked])
  return gaps.filter((g) => !(g.to >= want.to && g.to >= nowMs - LIVE_EDGE_SLACK_MS && g.to - g.from < LIVE_EDGE_SLACK_MS))
}

// ---- want / plan ---------------------------------------------------------------------------------

/**
 * What the view needs: visible +-25% (at least one day each side), clipped to [now - 90 d, now] and to
 * the floor (no request for time before any session existed). Null when nothing remains.
 */
export function wantRange(visible, nowMs, floorMs = -Infinity) {
  const span = visible.rightMs - visible.leftMs
  const pad = Math.max(span * 0.25, DAY_MS)
  const from = Math.max(visible.leftMs - pad, nowMs - MAX_WINDOW_MS, floorMs)
  const to = Math.min(visible.rightMs + pad, nowMs)
  return to - from > ROUND_TOLERANCE_MS ? { from, to } : null
}

/** Earliest created / first-seen over the loaded entries minus one day, or -Infinity when none. */
export function floorOf(entries) {
  let min = Infinity
  for (const e of entries) {
    for (const v of [e.createdMs, e.firstSeenMs]) if (typeof v === 'number' && v < min) min = v
  }
  return Number.isFinite(min) ? min - DAY_MS : -Infinity
}

/**
 * Turn gaps into requests: each gap grown to >= 7 d toward `direction` ('older' | 'newer') inside the
 * bounds, minus what is covered / blocked again, split into pieces <= 30 d, nearest to `centerMs` first.
 */
export function planRequests(gaps, { coverage = [], blocked = [], direction = 'older', minMs, maxMs, centerMs = 0 }) {
  const pieces = []
  for (const g of gaps) {
    let { from, to } = g
    if (to - from < MIN_GROW_MS) {
      if (direction === 'older') from = Math.max(minMs ?? -Infinity, to - MIN_GROW_MS)
      else to = Math.min(maxMs ?? Infinity, from + MIN_GROW_MS)
    }
    for (const sub of subtractIntervals({ from, to }, [...coverage, ...blocked])) {
      for (let a = sub.from; a < sub.to;) {
        const b = Math.min(a + MAX_PIECE_MS, sub.to)
        pieces.push({ from: a, to: b })
        a = b
      }
    }
  }
  const dist = (p) => (centerMs >= p.from && centerMs <= p.to ? 0 : Math.min(Math.abs(p.from - centerMs), Math.abs(p.to - centerMs)))
  return pieces.sort((a, b) => dist(a) - dist(b) || b.from - a.from)
}

/** Halves of a range, newest first. */
export function bisect(range) {
  const mid = Math.floor((range.from + range.to) / 2)
  return [{ from: mid, to: range.to }, { from: range.from, to: mid }]
}

// ---- merge ----------------------------------------------------------------------------------------

const keyOf = (s) => `${s.type}:${s.startMs}`

/**
 * Issue #2546: member count / total of a coalesced pair. Two server hulls from adjacent windows share
 * exactly the one stint that crossed the boundary (counted once); a stint inside the other adds nothing.
 * Best effort: only touched when either side is a merged hull.
 */
function absorbCounts(prev, s) {
  if (!prev.merged && !s.merged) return
  const prevEnd = prev.endMs === null ? Infinity : prev.endMs
  const sEnd = s.endMs === null ? Infinity : s.endMs
  const prevCount = prev.count ?? 1
  const prevTotal = prev.totalMs ?? (prev.endMs === null ? 0 : prev.endMs - prev.startMs)
  const sTotal = s.totalMs ?? (s.endMs === null ? 0 : s.endMs - s.startMs)
  if (sEnd <= prevEnd) { // contained: a duplicate of data prev already has
    prev.merged = true
    prev.count = prevCount
    prev.totalMs = prevTotal
    return
  }
  const overlap = Math.max(0, prevEnd - s.startMs)
  prev.merged = true
  prev.count = prevCount + (s.count ?? 1) - (overlap > 0 ? 1 : 0)
  prev.totalMs = prevTotal + sTotal - overlap
  if (s.openStartMs !== undefined) prev.openStartMs = s.openStartMs
  else if (s.endMs === null) prev.openStartMs = s.startMs
}

/** Sort and coalesce overlapping / touching stints of one type (backfill can merge across windows). */
export function coalesceStints(stints) {
  const sorted = [...stints].sort((a, b) => a.startMs - b.startMs)
  const last = {}
  const out = []
  for (const s of sorted) {
    const i = last[s.type]
    const prev = i === undefined ? null : out[i]
    if (prev && (prev.endMs === null || s.startMs <= prev.endMs)) {
      absorbCounts(prev, s)
      prev.endMs = prev.endMs === null || s.endMs === null ? null : Math.max(prev.endMs, s.endMs)
      prev.inferred = prev.inferred || s.inferred
    } else {
      last[s.type] = out.length
      out.push({ ...s })
    }
  }
  return out
}

/**
 * Merge a response window into the local base. `incoming` is a Map id -> normalized entry (newest
 * fetch). Per session: local stints outside [sinceMs, untilMs) are kept, the incoming ones replace the
 * window, boundary crossers dedupe by `type:startMs` (incoming wins) and overlapping ones coalesce.
 * Sessions in `touched` (live overlay changed while in flight) keep their local stint for the same key
 * and every local stint starting at or after `protectFromMs`. Sessions absent from the response are
 * dropped unless the overlay created them.
 */
export function mergeWindow(local, incoming, { sinceMs, untilMs, touched = new Set(), protectFromMs = Infinity, res = 0 }) {
  const out = new Map()
  for (const [id, inc] of incoming) {
    const loc = local.get(id)
    if (!loc) { out.set(id, { ...inc, stints: coalesceStints(inc.stints) }); continue }
    const byKey = new Map()
    for (const s of clipCoarse(loc.stints, sinceMs, untilMs, res)) if (s.startMs < sinceMs || s.startMs >= untilMs) byKey.set(keyOf(s), s)
    for (const s of inc.stints) byKey.set(keyOf(s), s)
    if (touched.has(id)) {
      for (const s of loc.stints) {
        const inWindow = s.startMs >= sinceMs && s.startMs < untilMs
        if (inWindow && (byKey.has(keyOf(s)) || s.startMs >= protectFromMs)) byKey.set(keyOf(s), s)
      }
    }
    out.set(id, { ...inc, stints: coalesceStints([...byKey.values()]), resets: mergeResets(loc.resets, inc.resets, sinceMs, untilMs) })
  }
  for (const [id, loc] of local) if (!incoming.has(id) && loc.overlay) out.set(id, loc)
  return out
}

/** Issue #2537: resets are per window (the newest 200 in it); keep the local ones outside the incoming window. */
function mergeResets(local = [], incoming = [], sinceMs, untilMs) {
  const keep = local.filter((r) => r.atMs < sinceMs || r.atMs >= untilMs)
  if (!keep.length) return incoming
  const seen = new Set(incoming.map((r) => r.atMs))
  return [...keep.filter((r) => !seen.has(r.atMs)), ...incoming].sort((a, b) => a.atMs - b.atMs)
}

/**
 * Issue #2546: a local stint fetched at a COARSER resolution than the incoming window is a hull that may
 * cross the window edge; left whole it would swallow the fresh fine stints on coalesce. Replace it by its
 * parts outside [sinceMs, untilMs) (copies keep res / count / totals / merged). Same or finer ones stay.
 */
function clipCoarse(stints, sinceMs, untilMs, res) {
  let out = null
  stints.forEach((s, i) => {
    const end = s.endMs === null ? Infinity : s.endMs
    if ((s.res ?? 0) <= res || end <= sinceMs || s.startMs >= untilMs) { if (out) out.push(s); return }
    if (!out) out = stints.slice(0, i)
    if (s.startMs < sinceMs) {
      const { openStartMs, ...rest } = s // eslint-disable-line no-unused-vars
      out.push({ ...rest, endMs: sinceMs })
    }
    if (end > untilMs) out.push({ ...s, startMs: untilMs })
  })
  return out ?? stints
}

export function countStints(map) {
  let n = 0
  for (const e of map.values()) n += e.stints.length
  return n
}

/** Remove every stint starting inside the slice from all entries (memory cap eviction). */
export function dropSlice(map, slice) {
  const out = new Map()
  for (const [id, e] of map) {
    const stints = e.stints.filter((s) => !(s.startMs >= slice.from && s.startMs < slice.to))
    out.set(id, stints.length === e.stints.length ? e : { ...e, stints })
  }
  return out
}

/** Farthest covered slice (<= `chunkMs`) from the interval of interest, or null. */
export function farthestSlice(coverage, keep, chunkMs = 7 * DAY_MS) {
  const centre = (keep.from + keep.to) / 2
  let best = null
  for (const c of coverage) {
    for (const part of subtractIntervals(c, [keep], 0)) {
      const olderSide = part.to <= centre
      const slice = olderSide
        ? { from: part.from, to: Math.min(part.to, part.from + chunkMs) }
        : { from: Math.max(part.from, part.to - chunkMs), to: part.to }
      const dist = olderSide ? centre - slice.from : slice.to - centre
      if (!best || dist > best.dist) best = { slice, dist }
    }
  }
  return best?.slice ?? null
}
