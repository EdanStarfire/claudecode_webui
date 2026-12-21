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
// A day label starts 3 px right of its midnight line and is up to ~40 px wide; the "Now" label is
// ~28 px wide, ends 6 px before the track edge and wants a 6 px gap: the label must be dropped when
// the tick is closer than 3 + 40 + 6 + 28 + 6 (+ margin) to the now x.
export const NOW_LABEL_CLEARANCE_PX = 88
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

/** API session -> store entry (seconds -> ms; server epochs are used as-is, never client-converted). */
export function normalizeSessionStints(s) {
  const ms = (v) => (finite(v) ? v * 1000 : null)
  const stints = (Array.isArray(s?.stints) ? s.stints : [])
    .filter((x) => STINT_TYPES.includes(x?.type) && finite(x.start))
    .map((x) => ({
      type: x.type,
      startMs: x.start * 1000,
      endMs: finite(x.end) ? x.end * 1000 : null,
      inferred: !!x.end_inferred,
    }))
    .sort((a, b) => a.startMs - b.startMs)
  return {
    createdMs: ms(s?.created_at),
    firstSeenMs: ms(s?.first_seen_at),
    hasLifecycle: !!s?.has_lifecycle_rows,
    stints,
    history: normalizeHistory(s?.history),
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
      prev.count += 1
      prev.lastEndMs = endOf(s)
      prev.approxEnd = prev.approxEnd || !!s.inferred
      prev.totalMs += Math.max(0, endOf(s) - s.startMs)
    } else {
      last[s.type] = out.length
      out.push({
        type: s.type, startMs: s.startMs, endMs: s.endMs, count: 1,
        firstStartMs: s.startMs, lastEndMs: endOf(s), approxEnd: !!s.inferred,
        totalMs: Math.max(0, endOf(s) - s.startMs),
      })
    }
  }
  return out
}

/** Rects for one row: open stints end at now, min width 1.5 px, culled to `range`, warnings last. */
export function drawRects(stints, scale, nowMs, range = { fromMs: scale.originMs, toMs: scale.endMs }) {
  const merged = mergeStints(stints, scale.pxPerMs, nowMs)
  const rects = []
  for (const m of merged) {
    const endMs = m.endMs === null ? nowMs : m.endMs
    const clipped = clipSegment({ ...m, endMs }, range)
    if (!clipped) continue
    const x0 = scale.x(clipped.startMs)
    const x1 = scale.x(clipped.endMs)
    const w = Math.max(MIN_STINT_PX, x1 - x0)
    // A stint forced to the minimum width keeps its END (the open one sits at the now line, inside
    // the track) instead of poking out past the right edge.
    const x = w > x1 - x0 ? Math.min(x0, scale.x(scale.endMs) - w) : x0
    rects.push({ ...m, open: m.endMs === null, x, w })
  }
  rects.sort((a, b) => PRIORITY[a.type] - PRIORITY[b.type] || a.startMs - b.startMs)
  return rects
}

/** Combined group bar: per-interval priority error > paused > processing, then merged. */
export function unionStints(childLists, pxPerMs, nowMs) {
  const all = []
  for (const list of childLists) {
    for (const s of list) {
      const endMs = s.endMs === null ? nowMs : s.endMs
      if (endMs >= s.startMs) all.push({ type: s.type, startMs: s.startMs, endMs, inferred: !!s.inferred })
    }
  }
  if (!all.length) return []
  const bounds = [...new Set(all.flatMap((s) => [s.startMs, s.endMs]))].sort((a, b) => a - b)
  const pieces = []
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i]
    const b = bounds[i + 1]
    let top = null
    for (const s of all) {
      if (s.startMs <= a && s.endMs >= b && (!top || PRIORITY[s.type] > PRIORITY[top.type])) top = s
    }
    if (top) pieces.push({ type: top.type, startMs: a, endMs: b, inferred: top.inferred })
  }
  // Adjacent same-type pieces always touch, so mergeStints (gap < 1.5 px) joins them.
  return mergeStints(pieces, pxPerMs, nowMs).map((m) => ({
    type: m.type, startMs: m.startMs, endMs: m.endMs, inferred: m.approxEnd,
  }))
}

/** Reducer for the live overlay: close the open stint at atMs, open one for a stint-type status. */
export function applyTransition(entry, { prevKey, nextKey, atMs }) {
  if (prevKey === nextKey) return entry
  const stints = entry.stints.map((s) => (s.endMs === null ? { ...s, endMs: Math.max(atMs, s.startMs) } : s))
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

/**
 * Local-midnight day ticks (browser time zone; midnights are built through Date so DST days of 23/25
 * hours stay on midnight). Labels whose box would reach the "Now" label (closer than NOW_LABEL_CLEARANCE_PX) are dropped (`showLabel` false).
 */
export function axisTicks(scale, nowMs) {
  const ticks = []
  const d = new Date(scale.originMs)
  d.setHours(0, 0, 0, 0)
  if (d.getTime() < scale.originMs) d.setDate(d.getDate() + 1)
  const nowX = scale.x(nowMs)
  while (d.getTime() <= scale.endMs) {
    const t = d.getTime()
    const x = scale.x(t)
    ticks.push({
      t, x, strong: true,
      label: `${WEEKDAY[d.getDay()]} ${d.getDate()}`,
      showLabel: Math.abs(nowX - x) >= NOW_LABEL_CLEARANCE_PX,
    })
    d.setDate(d.getDate() + 1)
  }
  return ticks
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
  const inView = `${stints.length} ${stints.length === 1 ? 'stint' : 'stints'} in view`
  if (open.length) {
    const s = open.reduce((a, b) => (b.startMs > a.startMs ? b : a))
    return `${(TYPE_LABEL[s.type] || s.type).toLowerCase()} since ${fmt(s.startMs)}, ${inView}`
  }
  const last = stints.reduce((a, b) => ((b.endMs ?? nowMs) > (a.endMs ?? nowMs) ? b : a))
  return `last stint ${(TYPE_LABEL[last.type] || last.type).toLowerCase()} ended ${fmt(last.endMs)}, ${inView}`
}
