// Portfolio timeline math (issue #2436, P4). Pure: every time is epoch ms; nothing here reads the
// clock or the DOM. The scale object is the zoom/pan seam: drawing takes {scale, range, nowMs} and
// never assumes a 14 day window, so P5 (zoom/pan, windowed loading) only changes the scale and the
// range, and #2437 (history backfill) only changes the data.

export const MIN_MS = 60000
export const HOUR_MS = 3600000
export const DAY_MS = 86400000
export const WINDOW_DAYS = 14
export const MARGIN_DAYS = 3
export const TRACK_MIN_PX = 600
export const MIN_STINT_PX = 1.5
export const MERGE_GAP_PX = 1.5
export const QUIET_TAIL_MS = 2 * MIN_MS
// Issue #2448: the now line sits this far left of the track's right edge so the end marker (unread
// outer radius 1.32 x 8 = 10.5 + 1 px half line + ~4 px air) never leaves the track cell. The
// inset is part of the scale seam: P5 (zoom/pan) must keep passing it through buildTrackScale.
export const TRACK_END_INSET_PX = 16
// Row metrics per density (P7, #2440, binds its option to PortfolioRows' `density`).
export const TRACK_METRICS = {
  normal: { rowH: 34, barH: 14, marker: 16 },
  compact: { rowH: 26, barH: 12, marker: 12 },
}

/** Draw order: warnings last so they stay on top. */
export const STINT_TYPES = ['processing', 'paused', 'error']
const PRIORITY = { processing: 1, paused: 2, error: 3 }
export const TYPE_LABEL = { processing: 'Processing', paused: 'Paused on you', error: 'Error' }

const finite = (v) => typeof v === 'number' && Number.isFinite(v)

// ---- scale seam -------------------------------------------------------------------------------

/** @returns {{x:(t:number)=>number, t:(px:number)=>number, widthPx:number, originMs:number, endMs:number, pxPerMs:number}} */
export function createScale({ originMs, endMs, pxPerMs, widthPx = (endMs - originMs) * pxPerMs }) {
  return {
    originMs,
    endMs,
    pxPerMs,
    widthPx,
    x: (t) => (t - originMs) * pxPerMs,
    t: (px) => originMs + px / pxPerMs,
  }
}

/**
 * P4 scale: the last `windowMs` ending at now, fitted to the track viewport (never under 600 px).
 * `widthPx` stays the full cell width; now sits `rightInsetPx` left of it (x(now) = px - inset).
 */
export function buildTrackScale({ nowMs, viewportPx, windowMs = WINDOW_DAYS * DAY_MS, rightInsetPx = TRACK_END_INSET_PX }) {
  const px = Math.max(finite(viewportPx) ? viewportPx : 0, TRACK_MIN_PX)
  return createScale({ originMs: nowMs - windowMs, endMs: nowMs, pxPerMs: (px - rightInsetPx) / windowMs, widthPx: px })
}

/** Time range covered by the visible pixels plus a margin (default one viewport each side). */
export function visibleRange(scale, scrollLeft, viewportPx, marginPx = viewportPx) {
  return { fromMs: scale.t(scrollLeft - marginPx), toMs: scale.t(scrollLeft + viewportPx + marginPx) }
}

/** Clip {startMs, endMs} to the range; null when disjoint. endMs must be a number. */
export function clipSegment(seg, range) {
  const startMs = Math.max(seg.startMs, range.fromMs)
  const endMs = Math.min(seg.endMs, range.toMs)
  if (endMs < startMs || (endMs === startMs && seg.endMs !== seg.startMs)) return null
  return { ...seg, startMs, endMs }
}

// ---- stints -----------------------------------------------------------------------------------

/** API reset rows -> `[{atMs, kind, source, boundary, run}]`, oldest first; unknown shapes are dropped. */
export function normalizeResets(list) {
  if (!Array.isArray(list)) return []
  return list
    .filter((r) => finite(r?.at))
    .map((r) => ({
      atMs: r.at * 1000,
      kind: r.kind === 'clear' ? 'clear' : 'reset',
      source: typeof r.source === 'string' ? r.source : 'owner',
      boundary: r.boundary === true,
      run: r.boundary === true && finite(r.run) ? r.run : null,
    }))
    .sort((a, b) => a.atMs - b.atMs)
}

/** API session -> store entry (seconds -> ms; server epochs are used as-is, never client-converted). */
export function normalizeSessionStints(s, res = 0) {
  const ms = (v) => (finite(v) ? v * 1000 : null)
  const stints = (Array.isArray(s?.stints) ? s.stints : [])
    .filter((x) => STINT_TYPES.includes(x?.type) && finite(x.start))
    .map((x) => {
      const st = {
        type: x.type,
        startMs: x.start * 1000,
        endMs: finite(x.end) ? x.end * 1000 : null,
        inferred: !!x.end_inferred,
      }
      // Issue #2546: a server-merged stint carries its member count and closed total; `res` (the
      // resolution it was fetched at, absent = exact) drives the window merge rule.
      if (x.merged === true && finite(x.count) && x.count > 1) {
        st.merged = true
        st.count = x.count
        st.totalMs = finite(x.total_s) ? x.total_s * 1000 : 0
        if (finite(x.open_start)) st.openStartMs = x.open_start * 1000
      }
      if (res > 0) st.res = res
      return st
    })
    .sort((a, b) => a.startMs - b.startMs)
  return {
    createdMs: ms(s?.created_at),
    firstSeenMs: ms(s?.first_seen_at),
    hasLifecycle: !!s?.has_lifecycle_rows,
    stints,
    history: normalizeHistory(s?.history),
    // Issue #2537: run bookkeeping (old Backend: no resets, run 1)
    resets: normalizeResets(s?.resets),
    resetCount: finite(s?.reset_count) && s.reset_count > 0 ? s.reset_count : 0,
    run: finite(s?.run) && s.run >= 1 ? s.run : 1,
    runStartMs: finite(s?.reset_count) && s.reset_count > 0 ? ms(s?.run_started_at) : null,
    resetsTruncated: s?.resets_truncated === true,
  }
}

export const HISTORY_COVERAGE = ['complete', 'rebuilding', 'pending', 'partial', 'unrebuildable', 'unknown']

/** Issue #2437: per-session history coverage; absent / unknown values degrade to 'unknown' (old backend). */
export function normalizeHistory(h) {
  const coverage = HISTORY_COVERAGE.includes(h?.coverage) ? h.coverage : 'unknown'
  return {
    coverage,
    coveredFromMs: finite(h?.covered_from) ? h.covered_from * 1000 : null,
    reason: typeof h?.reason === 'string' && h.reason ? h.reason : null,
  }
}

/** Issue #2437: top-level rebuild progress; absent / malformed -> idle (old backend). */
export function normalizeRebuild(r) {
  const n = (v) => (finite(v) && v >= 0 ? Math.floor(v) : 0)
  return {
    state: r?.state === 'running' ? 'running' : 'idle',
    total: n(r?.sessions_total),
    done: n(r?.sessions_done),
    unrebuildable: n(r?.sessions_unrebuildable),
    generation: finite(r?.generation) ? r.generation : null,
  }
}

/** serverOffsetMs: server clock minus the client clock at the midpoint of the request. */
export function computeOffsetMs(serverTimeS, tSendMs, tRecvMs) {
  if (!finite(serverTimeS)) return 0
  return serverTimeS * 1000 - (tSendMs + tRecvMs) / 2
}

/** Processing time a stint stands for: its closed total (server-merged) or its own span, plus the open part up to now. */
function memberTotalMs(s, nowMs) {
  const closed = s.totalMs ?? (s.endMs === null ? 0 : Math.max(0, s.endMs - s.startMs))
  if (s.endMs !== null) return closed
  return closed + Math.max(0, (nowMs ?? s.startMs) - (s.openStartMs ?? s.startMs))
}

/**
 * Merge neighbours of the SAME type whose gap is under `mergeGapPx` on screen. Open stints (endMs
 * null) end at nowMs for the merge decision and stay open in the result.
 * @returns {{type, startMs, endMs:number|null, count, firstStartMs, lastEndMs, approxEnd, totalMs}[]}
 */
export function mergeStints(stints, pxPerMs, nowMs = null, mergeGapPx = MERGE_GAP_PX) {
  const sorted = [...stints].sort((a, b) => a.startMs - b.startMs)
  const out = []
  const last = {} // type -> index of the latest merged item of that type
  const endOf = (s) => (s.endMs === null ? (nowMs ?? s.startMs) : s.endMs)
  for (const s of sorted) {
    const i = last[s.type]
    const prev = i === undefined ? null : out[i]
    if (prev && prev.endMs !== null && (s.startMs - prev.endMs) * pxPerMs < mergeGapPx) {
      prev.endMs = s.endMs
      prev.count += s.count ?? 1
      prev.lastEndMs = endOf(s)
      prev.approxEnd = prev.approxEnd || !!s.inferred
      prev.totalMs += memberTotalMs(s, nowMs)
    } else {
      last[s.type] = out.length
      out.push({
        type: s.type, startMs: s.startMs, endMs: s.endMs, count: s.count ?? 1,
        firstStartMs: s.startMs, lastEndMs: endOf(s), approxEnd: !!s.inferred,
        totalMs: memberTotalMs(s, nowMs),
      })
    }
  }
  return out
}

/**
 * Rects for one row: open stints end at now, min width 1.5 px, culled to `range` BEFORE merging (the
 * range is padded by the merge gap), warnings last. The default range is the whole track cell.
 */
export function drawRects(stints, scale, nowMs, range = { fromMs: scale.originMs, toMs: scale.t(scale.widthPx) }) {
  const near = cullStints(stints, range, scale.pxPerMs, nowMs)
  const merged = mergeStints(near, scale.pxPerMs, nowMs)
  const nowX = scale.x(nowMs)
  const rects = []
  for (const m of merged) {
    const endMs = m.endMs === null ? nowMs : m.endMs
    const clipped = clipSegment({ ...m, endMs }, range)
    if (!clipped) continue
    const x0 = scale.x(clipped.startMs)
    const x1 = scale.x(clipped.endMs)
    const w = Math.max(MIN_STINT_PX, x1 - x0)
    // A stint forced to the minimum width keeps its END (the open one sits at the now line, inside
    // the track) instead of poking out past the now line.
    const x = w > x1 - x0 ? Math.min(x0, Math.max(nowX, x1) - w) : x0
    rects.push({ ...m, open: m.endMs === null, x, w })
  }
  rects.sort((a, b) => PRIORITY[a.type] - PRIORITY[b.type] || a.startMs - b.startMs)
  return rects
}

/**
 * Data-only part of the group bar: per-interval priority error > paused > processing over all child
 * stints (open ones end at nowMs). Independent of the scale, so a caller can cache it per data / now.
 */
export function unionPieces(childLists, nowMs) {
  const items = []
  for (const list of childLists) {
    for (const s of list) {
      const endMs = s.endMs === null ? nowMs : s.endMs
      if (endMs > s.startMs) items.push({ type: s.type, startMs: s.startMs, endMs, inferred: !!s.inferred })
    }
  }
  if (!items.length) return []
  // Sweep over the interval bounds (O(n log n)): per type the active items in start order; the top
  // priority type with an active item owns the interval.
  const events = []
  items.forEach((it, i) => { events.push({ t: it.startMs, add: true, i }); events.push({ t: it.endMs, add: false, i }) })
  events.sort((a, b) => a.t - b.t || (a.add === b.add ? 0 : a.add ? 1 : -1)) // ends before starts at one instant
  const active = { processing: new Map(), paused: new Map(), error: new Map() }
  const pieces = []
  let k = 0
  while (k < events.length) {
    const t = events[k].t
    for (; k < events.length && events[k].t === t; k++) {
      const e = events[k]
      if (e.add) active[items[e.i].type].set(e.i, items[e.i])
      else active[items[e.i].type].delete(e.i)
    }
    if (k >= events.length) break
    const next = events[k].t
    const type = ['error', 'paused', 'processing'].find((ty) => active[ty].size)
    if (type && next > t) pieces.push({ type, startMs: t, endMs: next, inferred: active[type].values().next().value.inferred })
  }
  return pieces
}

/** Pieces overlapping `range` (padded by the merge gap): what a pan / zoom frame still has to merge. */
export function cullStints(list, range, pxPerMs, nowMs = null) {
  const padMs = (MERGE_GAP_PX * 2) / pxPerMs
  return list.filter((s) => (s.endMs === null ? (nowMs ?? s.startMs) : s.endMs) >= range.fromMs - padMs && s.startMs <= range.toMs + padMs)
}

/** Per-frame part: merge neighbours of the (already cached) pieces. */
export function mergePieces(pieces, pxPerMs, nowMs) {
  // Adjacent same-type pieces always touch, so mergeStints (gap < 1.5 px) joins them.
  return mergeStints(pieces, pxPerMs, nowMs).map((m) => ({
    type: m.type, startMs: m.startMs, endMs: m.endMs, inferred: m.approxEnd,
  }))
}

/** Combined group bar: per-interval priority error > paused > processing, then merged. */
export function unionStints(childLists, pxPerMs, nowMs) {
  return mergePieces(unionPieces(childLists, nowMs), pxPerMs, nowMs)
}

/** Reducer for the live overlay: close the open stint at atMs, open one for a stint-type status. */
export function applyTransition(entry, { prevKey, nextKey, atMs }) {
  if (prevKey === nextKey) return entry
  const stints = entry.stints.map((s) => {
    if (s.endMs !== null) return s
    const endMs = Math.max(atMs, s.startMs)
    if (!s.merged) return { ...s, endMs }
    // Issue #2546: an open server-merged stint closes with its open member's time added to the total.
    const { openStartMs, ...rest } = s
    return { ...rest, endMs, totalMs: (s.totalMs ?? 0) + Math.max(0, endMs - (openStartMs ?? s.startMs)) }
  })
  if (STINT_TYPES.includes(nextKey)) stints.push({ type: nextKey, startMs: atMs, endMs: null, inferred: false })
  return { ...entry, stints }
}

/** Start of the open stint of `type`, else null (AC22 age source). */
export function openStintStart(entry, type) {
  const open = entry?.stints?.filter((s) => s.endMs === null && s.type === type) ?? []
  return open.length ? Math.max(...open.map((s) => s.startMs)) : null
}

// ---- lifeline ---------------------------------------------------------------------------------

/**
 * Solid line from first-seen to the last activity (or now if live). Without lifecycle rows the line
 * starts at created_at and is dotted (pre-#2430 history unknown); a non-live session whose last
 * activity is more than ~2 min old gets a separate quiet tail up to now.
 */
export function buildLifeline({ createdMs, firstSeenMs, hasLifecycle, activityMs, live, nowMs }) {
  const startMs = hasLifecycle ? (firstSeenMs ?? createdMs) : (createdMs ?? firstSeenMs)
  if (!finite(startMs)) return null
  const act = finite(activityMs) ? Math.min(Math.max(activityMs, startMs), nowMs) : startMs
  const endMs = live ? nowMs : act
  const quietTail = !live && nowMs - act > QUIET_TAIL_MS ? { fromMs: act, toMs: nowMs } : null
  return { startMs: Math.min(startMs, nowMs), endMs, dotted: !hasLifecycle, quietTail }
}

// ---- end marker -------------------------------------------------------------------------------

/**
 * Geometry of the end marker for a halo diameter `size` (16 normal, 12 compact), all fractions of
 * R = size / 2 measured from the owner's mockup keys (22 px key = R 11).
 */
export function markerGeometry(size) {
  const R = size / 2
  const stroke = Math.max(1.5, 0.22 * R)
  return {
    R,
    halo: R,
    filled: 0.82 * R,
    ring: { r: 0.71 * R, stroke },
    half: { r: 0.74 * R, stroke },
    triangle: {
      points: [[0, -0.87 * R], [0.92 * R, 0.75 * R], [-0.92 * R, 0.75 * R]],
      haloStroke: 0.22 * R,
    },
    unread: { outer: 1.32 * R, ring: 1.18 * R, ringStroke: size >= 16 ? 2.5 : 2, inner: 1.02 * R },
    pulse: { r: R + 2.5, stroke: 1.5 },
  }
}

const MARKER_PULSE = ['processing', 'paused', 'starting']
const MARKER_UNREAD = ['idle', 'stopped']

/**
 * What the track draws at the end of a session row: null, or {atMs, shape, unread, pulse}. `shape`
 * null = unread overlay only (stopped + unread). `atMs` is the lifeline end (now for live sessions,
 * last activity for stopped), null when there is no lifeline (the caller falls back to now).
 */
export function endMarkerSpec({ statusKey, shape, unread = false, lifeline = null }) {
  const atMs = lifeline ? lifeline.endMs : null
  if (statusKey === 'stopped') return unread ? { atMs, shape: null, unread: true, pulse: false } : null
  return {
    atMs,
    shape,
    unread: !!unread && MARKER_UNREAD.includes(statusKey),
    pulse: MARKER_PULSE.includes(statusKey),
  }
}

// ---- axis -------------------------------------------------------------------------------------

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_NAME = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad2 = (n) => String(n).padStart(2, '0')
export const TICK_MIN_GAP_PX = 78
export const NOW_LABEL_WIDTH_PX = 28
// Per-character width estimates for the 11 px axis labels (measured: weight 500 ~6.3-7.1, weight 700 up to ~7.7 px).
// The bold estimate used to be the regular one, so a bold "Wed 23" (46 px) was judged 38 px wide and could
// end under the Now label depending on the time of day (issue #2487).
export const LABEL_CHAR_PX = 6.4
export const LABEL_CHAR_PX_STRONG = 7.8

const utcDay = (d) => Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS)
const dayLabel = (d) => `${WEEKDAY[d.getDay()]} ${d.getDate()}`
const dateLabel = (d) => `${MONTH_NAME[d.getMonth()]} ${d.getDate()}`

/**
 * THE tick table (the one place to edit tick steps and label formats; owner's spec 6.1). One entry per step, smallest first:
 *  - `ms`: nominal interval (selection only; ticks come from local Date arithmetic so DST days stay aligned)
 *  - `hours`: for hour steps, local hours h with h % hours === 0
 *  - `onDay(d)`: for day-or-longer steps, does the local midnight `d` carry a tick
 *  - `format(d, hour)`: {label, strong}
 */
export const TICK_LADDER = [
  { id: '1h', ms: HOUR_MS, hours: 1 },
  { id: '3h', ms: 3 * HOUR_MS, hours: 3 },
  { id: '6h', ms: 6 * HOUR_MS, hours: 6 },
  { id: '12h', ms: 12 * HOUR_MS, hours: 12 },
  { id: '1d', ms: DAY_MS, onDay: () => true, format: (d) => ({ label: dayLabel(d), strong: true }) },
  { id: '2d', ms: 2 * DAY_MS, onDay: (d) => utcDay(d) % 2 === 0, format: (d) => ({ label: dateLabel(d), strong: true }) },
  { id: '1w', ms: 7 * DAY_MS, onDay: (d) => d.getDay() === 1, format: (d) => ({ label: dateLabel(d), strong: true }) },
  { id: '2w', ms: 14 * DAY_MS, onDay: (d) => d.getDay() === 1 && Math.floor((utcDay(d) - 4) / 7) % 2 === 0, format: (d) => ({ label: dateLabel(d), strong: true }) },
  {
    id: '1mo', ms: 30.4 * DAY_MS, onDay: (d) => d.getDate() === 1,
    format: (d) => ({ label: d.getMonth() === 0 ? `Jan ${d.getFullYear()}` : MONTH_NAME[d.getMonth()], strong: true }),
  },
]
const hourFormat = (d, h) => (h === 0 ? { label: dayLabel(d), strong: true } : { label: `${pad2(h)}:00`, strong: false })

/** Smallest ladder entry whose interval is at least `minGapPx` wide at `pxPerMs`. */
export function selectTick(pxPerMs, minGapPx = TICK_MIN_GAP_PX) {
  return TICK_LADDER.find((e) => e.ms * pxPerMs >= minGapPx) ?? TICK_LADDER[TICK_LADDER.length - 1]
}

/** Local ticks of `entry` in [fromMs, toMs], generated per local day (DST safe). */
function generateTicks(entry, fromMs, toMs) {
  const out = []
  const d = new Date(fromMs)
  d.setHours(0, 0, 0, 0)
  const end = toMs
  for (let guard = 0; d.getTime() <= end && guard < 400; guard++) {
    const y = d.getFullYear()
    const m = d.getMonth()
    const day = d.getDate()
    if (entry.hours) {
      for (let h = 0; h < 24; h += entry.hours) {
        const t = new Date(y, m, day, h).getTime()
        if (new Date(t).getHours() !== h) continue // nonexistent (spring forward)
        out.push({ t, ...hourFormat(d, h) })
        const again = t + HOUR_MS
        if (new Date(again).getHours() === h) out.push({ t: again, ...hourFormat(d, h) }) // fall back: twice
      }
    } else if (entry.onDay(d)) {
      out.push({ t: d.getTime(), ...entry.format(d) })
    }
    d.setDate(d.getDate() + 1)
    d.setHours(0, 0, 0, 0)
  }
  return out.filter((t) => t.t >= fromMs && t.t <= toMs).sort((a, b) => a.t - b.t)
}

/**
 * Adaptive axis ticks for the visible range (+ one step of margin). `showLabel` is false when the
 * label box would overlap the "Now" label box, would leave the cell on the right, or would start left of
 * `visibleFromPx` (the first track pixel not covered by the sticky Session column; issue #2505: a phone scrolls the
 * track under it and a label starting there would read cut, e.g. "Dec 21" as "21"). With now outside the track
 * nothing is dropped for Now.
 */
export function axisTicks(scale, nowMs, { range = null, visibleFromPx = 0, visibleToPx = scale.widthPx } = {}) {
  const entry = selectTick(scale.pxPerMs)
  const from = range ? range.fromMs : scale.originMs
  const to = range ? range.toMs : scale.t(scale.widthPx)
  const step = entry.ms
  const nowX = scale.x(nowMs)
  const nowInside = nowX >= 0 && nowX <= scale.widthPx
  const out = []
  for (const t of generateTicks(entry, from - step, to + step)) {
    const x = scale.x(t.t)
    const w = t.label.length * (t.strong ? LABEL_CHAR_PX_STRONG : LABEL_CHAR_PX)
    const overlapsNow = nowInside && x + 3 < nowX + NOW_LABEL_WIDTH_PX / 2 + 6 && x + 3 + w > nowX - NOW_LABEL_WIDTH_PX / 2 - 6
    // The one step of margin only makes sure a label that starts left of the cell still shows; ticks
    // wholly outside the cell are not returned.
    if (x > scale.widthPx || x + 3 + w < 0) continue
    out.push({ t: t.t, x, strong: t.strong, label: t.label, showLabel: !overlapsNow && x + 3 + w <= Math.min(scale.widthPx, visibleToPx) && x + 3 >= visibleFromPx, step: entry.id })
  }
  return out
}

// ---- text -------------------------------------------------------------------------------------

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n) => String(n).padStart(2, '0')

export function formatStamp(ms) {
  const d = new Date(ms)
  return `${MONTH[d.getMonth()]} ${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** "1h 15m" / "4m" / "<1m" / "2d 3h". */
export function formatSpan(ms) {
  if (!finite(ms) || ms < MIN_MS) return '<1m'
  const days = Math.floor(ms / DAY_MS)
  const hours = Math.floor((ms % DAY_MS) / HOUR_MS)
  const mins = Math.floor((ms % HOUR_MS) / MIN_MS)
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`
  if (hours) return mins ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
}

/** Tooltip / aria text for a merged stint item (mergeStints output, optionally with `open`). */
export function stintTooltip(m, { nowMs = null, fmt = formatStamp, span = formatSpan } = {}) {
  const label = TYPE_LABEL[m.type] || m.type
  if (m.count > 1) {
    const noun = m.type === 'paused' ? 'paused' : m.type
    return `${m.count} ${noun} stints, total ${span(m.totalMs)}`
  }
  const open = m.endMs === null
  const end = open ? (nowMs ?? m.startMs) : m.endMs
  const range = open ? `${fmt(m.startMs)} – now` : `${fmt(m.startMs)} – ${fmt(m.endMs)}`
  return `${label} · ${range} (${span(end - m.startMs)})${m.approxEnd ? ' · approx. end' : ''}`
}

/** Row summary for the aria-label: the open (or latest) stint plus the number in view. */
export function stintSummary(stints, nowMs, { fmt = formatStamp } = {}) {
  if (!stints?.length) return ''
  const open = stints.filter((s) => s.endMs === null)
  const total = stints.reduce((n, s) => n + (s.count ?? 1), 0)
  const inView = `${total} ${total === 1 ? 'stint' : 'stints'} in view`
  if (open.length) {
    const s = open.reduce((a, b) => (b.startMs > a.startMs ? b : a))
    return `${(TYPE_LABEL[s.type] || s.type).toLowerCase()} since ${fmt(s.startMs)}, ${inView}`
  }
  const last = stints.reduce((a, b) => ((b.endMs ?? nowMs) > (a.endMs ?? nowMs) ? b : a))
  return `last stint ${(TYPE_LABEL[last.type] || last.type).toLowerCase()} ended ${fmt(last.endMs)}, ${inView}`
}
