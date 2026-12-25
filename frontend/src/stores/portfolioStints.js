import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import { retryDelayMs } from '@/utils/retryAfter'
import { DAY_MS, MIN_MS, applyTransition, computeOffsetMs, normalizeRebuild, normalizeSessionStints } from '@/utils/portfolioTimeline'
import { formatRangeText } from '@/utils/portfolioView'
import { MAX_EXPANDED_PER_PAGE, MAX_EXPANDED_PER_SESSION, buildRuns, isExpandable } from '@/utils/portfolioRuns'
import {
  MAX_LOADED_STINTS, MAX_WINDOW_MS, MIN_BISECT_MS, addCovered, bisect, blockedFor, coalesceStints, countStints, coverageFor, dropSlice,
  farthestSlice, floorOf, invalidateFrom, mergeWindow, missing, normalizeCoverage, normalizeIntervals, planRequests,
  subtractCoverage,
} from '@/utils/portfolioWindows'

// Issue #2436 (Portfolio P4) + #2438 (P5): stint history for the timeline track from GET
// /api/portfolio/stints (#2430) plus a live overlay of transitions this page observed.
//
// Windowed loading (P5): the base is a set of covered time intervals, each fetched by one request.
// `ensureRange(want)` fills only what is missing, ONE request in flight, pieces <= 30 d, nearest to the
// view first; nothing runs on a timer (the loader composable debounces). `status` describes the FIRST
// load / scope change only (idle | loading | ready | unavailable | partial); extra windows report
// through `loadingRanges`, `failedRanges`, `tooLargeRanges` and `notice` and never change `status`
// (PortfolioRows scrolls to now on every status change).
//
// Resolution (issue #2546): every request carries `resolution_ms` (the loader's ladder step for the
// current zoom, 0 = exact) and the server merges stints closer than that. `coverage` entries are
// {from, to, res}; a window fetched at a finer-or-equal res serves any coarser need, a coarser one is a
// gap again when the view zooms in (refetched through the same single-in-flight queue). Zooming out never
// refetches. A response is always applied tagged with the res it was fetched at.
export const FIRST_LOAD_DAYS = 17
export const MAX_BISECT_REQUESTS = 6
// Longer than the live-edge slack, so the invalidated tail is a real gap that gets refetched.
const RECONCILE_MARGIN_MS = 15 * MIN_MS

function errorInfo(e) {
  const detail = e?.data?.detail
  const obj = detail && typeof detail === 'object' ? detail : null
  return { status: typeof e?.status === 'number' ? e.status : null, code: obj?.code ?? null, limit: obj?.limit ?? null }
}

export const usePortfolioStintsStore = defineStore('portfolioStints', () => {
  const status = ref('idle')
  // sessionId -> {createdMs, firstSeenMs, hasLifecycle, stints[], history, overlay?}; replaced wholesale, never mutated.
  const byId = shallowRef(new Map())
  const offsetMs = ref(0)
  const notice = ref(null) // {kind: 'info'|'warn', text, retry: boolean}
  // Issue #2437: history-rebuild progress (A7 contract); idle when the backend does not send it.
  const historyRebuild = ref(normalizeRebuild(null))
  // Generation of the response the current base came from; the poller refreshes when it differs.
  const baseGeneration = ref(null)
  // Issue #2438: fetched time intervals ({from, to} ms, exactly what was sent), in-flight / failed /
  // too-large ranges for the UI, and the range the view wants.
  const coverage = shallowRef([])
  const loadingRanges = ref([])
  const failedRanges = ref([])
  const tooLargeRanges = ref([])
  const lastWant = shallowRef(null)
  // Issue #2537: expanded earlier runs, kept OUT of byId (base windowing, coverage and group unions never see
  // them): sessionId -> Map(runNumber -> {status: 'loading'|'ready', stints, res, startMs, endMs, used}).
  const runsById = shallowRef(new Map())
  let runClock = 0

  let needRes = 0 // resolution_ms the view needs now (ladder step)
  let seq = 0
  let lastProjectId = null
  let lastSyncMs = null
  let panDirection = 'older'
  let drainPromise = null
  let drainSeq = -1
  let drainSilent = false
  let refreshing = null
  let refreshTrailing = false
  const activeRequests = new Set() // {touched: Set<id>} per request in flight
  // Issue #2487: pending Retry-After waits ({timer, resolve}); cancelled on scope change / reset.
  const retryWaits = new Set()

  function waitRetry(ms) {
    return new Promise((resolve) => {
      const w = { timer: null, resolve }
      w.timer = setTimeout(() => { retryWaits.delete(w); resolve() }, ms)
      retryWaits.add(w)
    })
  }

  function cancelRetryWaits() {
    for (const w of retryWaits) { clearTimeout(w.timer); w.resolve() }
    retryWaits.clear()
  }

  /** Server-aligned now (AC9): the client clock only supplies elapsed time between server syncs. */
  function alignedNow() { return Date.now() + offsetMs.value }
  /** Start of the earliest known session minus a day: no request goes before it. */
  function floorMs() { return floorOf(byId.value.values()) }
  // Failed ranges block at any res; a too-large one only needs equal or finer (a coarser request may fit).
  const blocked = (res = needRes) => [...failedRanges.value, ...blockedFor(tooLargeRanges.value, res)]

  function defaultWant() {
    const now = alignedNow()
    return { from: now - FIRST_LOAD_DAYS * DAY_MS, to: now }
  }

  async function requestWindow(projectId, range, res = 0) {
    const tSend = Date.now()
    const nowMs = tSend + offsetMs.value
    const sinceS = Math.floor(range.from / 1000)
    const untilS = Math.ceil(Math.min(range.to, nowMs) / 1000)
    // runs=current: the base shows the current run only; earlier runs are the placeholder (issue #2537)
    const params = { since: sinceS, until: untilS, resolution_ms: res, runs: 'current' }
    if (projectId) params.project_id = projectId
    const rec = { touched: new Set() }
    activeRequests.add(rec)
    try {
      const response = await apiGet('/api/portfolio/stints', { params })
      return { res: response, resolutionMs: res, rec, tSend, tRecv: Date.now(), sinceMs: sinceS * 1000, untilMs: untilS * 1000, protectFromMs: nowMs }
    } finally {
      activeRequests.delete(rec)
    }
  }

  function applyResponse(r, adoptGeneration) {
    const incoming = new Map()
    for (const s of Array.isArray(r.res?.sessions) ? r.res.sessions : []) {
      if (s?.session_id) incoming.set(s.session_id, normalizeSessionStints(s, r.resolutionMs))
    }
    byId.value = mergeWindow(byId.value, incoming, {
      sinceMs: r.sinceMs, untilMs: r.untilMs, touched: r.rec.touched, protectFromMs: r.protectFromMs, res: r.resolutionMs,
    })
    coverage.value = addCovered(coverage.value, { from: r.sinceMs, to: r.untilMs, res: r.resolutionMs })
    historyRebuild.value = normalizeRebuild(r.res?.history_rebuild)
    // Only the first load and a refresh (which refetch the wanted range after dropping all coverage) adopt
    // the generation; a lazily fetched window of a newer generation must not hide that the others are older.
    if (adoptGeneration || baseGeneration.value === null) baseGeneration.value = historyRebuild.value.generation
    offsetMs.value = computeOffsetMs(r.res?.server_time, r.tSend, r.tRecv)
    lastSyncMs = r.tRecv + offsetMs.value
    enforceCap()
  }

  /** Hard memory cap: evict covered slices farthest from the wanted range (they refetch when wanted). */
  function enforceCap() {
    let guard = 0
    while (countStints(byId.value) > MAX_LOADED_STINTS && guard++ < 64) {
      const keep = lastWant.value ?? { from: alignedNow() - 14 * DAY_MS, to: alignedNow() }
      const slice = farthestSlice(coverage.value, keep)
      if (!slice) return
      byId.value = dropSlice(byId.value, slice)
      coverage.value = subtractCoverage(coverage.value, slice)
    }
  }

  const rangeText = (r) => formatRangeText(r.from, r.to, { nowMs: alignedNow() })
  const same = (a, b) => a.from === b.from && a.to === b.to

  function markTooLarge(range, res = needRes, limit = null) {
    tooLargeRanges.value = normalizeCoverage([...tooLargeRanges.value, { ...range, res }], 0)
    notice.value = {
      kind: coverage.value.length ? 'info' : 'warn',
      retry: false,
      text: limit === 'sessions'
        ? 'Too many sessions in this scope (limit 1,000). Pick a project.'
        : `Too many stints for ${rangeText(range)}, even merged. Pick a project or use a shorter range.`,
    }
  }

  function markFailed(range, { code }) {
    failedRanges.value = normalizeIntervals([...failedRanges.value, range], 0)
    notice.value = {
      kind: 'warn',
      retry: true,
      text: code === 'audit_unavailable' ? 'Timeline data unavailable (audit not available).' : 'Timeline data unavailable.',
    }
  }

  /** Fetch one range; a 413 bisects (newest half first) down to a day, at most 6 extra requests. */
  async function resolveRange(range, mine, ctx, silent) {
    if (ctx.requests > MAX_BISECT_REQUESTS) { markTooLarge(range, ctx.res); return }
    ctx.requests++
    if (!silent) loadingRanges.value = [...loadingRanges.value, range]
    try {
      const r = await requestWindow(lastProjectId, range, ctx.res)
      if (mine !== seq) return
      applyResponse(r, silent || status.value === 'loading')
    } catch (e) {
      if (mine !== seq) return
      const info = errorInfo(e)
      if (info.status === 413) {
        const small = range.to - range.from < 2 * MIN_BISECT_MS
        if (info.limit === 'sessions' || small) { markTooLarge(range, ctx.res, info.limit); return }
        for (const half of bisect(range)) {
          if (mine !== seq) return
          await resolveRange(half, mine, ctx, silent)
        }
        return
      }
      if (info.status === 503 && e?.retryAfter != null && !ctx.retried503) {
        // One bounded automatic retry per range when the server says when to come back (issue #2487).
        ctx.retried503 = true
        await waitRetry(retryDelayMs(e, 0))
        if (mine !== seq) return
        ctx.requests-- // the wait and its single retry do not eat the bisect budget
        await resolveRange(range, mine, ctx, silent)
        return
      }
      if (silent) ctx.silentFailed = true // stale data stays; the next refresh retries
      else markFailed(range, info)
    } finally {
      loadingRanges.value = loadingRanges.value.filter((x) => !same(x, range))
    }
  }

  /** The next request for `lastWant`, recomputed each time so stale plan pieces are dropped. */
  function nextPiece() {
    const now = alignedNow()
    const wanted = lastWant.value
    if (!wanted) return null
    // No request for time before the earliest known session existed.
    const want = { from: Math.max(wanted.from, floorMs()), to: wanted.to }
    if (want.to <= want.from) return null
    const covered = coverageFor(coverage.value, needRes)
    const gaps = missing(want, covered, blocked(), now)
    if (!gaps.length) return null
    const pieces = planRequests(gaps, {
      coverage: covered, blocked: blocked(), direction: panDirection,
      minMs: Math.max(now - MAX_WINDOW_MS, floorMs()), maxMs: now, centerMs: (want.from + want.to) / 2,
    })
    return pieces[0] ?? null
  }

  function settleStatus() {
    if (status.value !== 'loading') return
    if (coverage.value.length) status.value = tooLargeRanges.value.length ? 'partial' : 'ready'
    else status.value = failedRanges.value.length || tooLargeRanges.value.length ? 'unavailable' : 'ready'
    if (status.value === 'ready') notice.value = null
  }

  function drain(silent = false) {
    if (drainPromise && drainSeq === seq) return drainPromise
    const mine = seq
    drainSeq = mine
    drainSilent = silent
    let finished = false
    let p = null
    p = (async () => {
      try {
        for (;;) {
          if (mine !== seq) return
          const piece = nextPiece()
          if (!piece) break
          const ctx = { requests: 0, silentFailed: false, res: needRes }
          await resolveRange(piece, mine, ctx, drainSilent && status.value !== 'loading')
          if (mine !== seq) return
          settleStatus()
          if (ctx.silentFailed) break
        }
        if (mine === seq) settleStatus()
      } finally {
        finished = true
        if (drainPromise === p) drainPromise = null
      }
    })()
    // A drain that ends synchronously (nothing to fetch) must not stay registered.
    drainPromise = finished ? null : p
    return p
  }

  /**
   * First load / scope change: everything of the previous scope is dropped before the first request.
   * @param {{projectId?: string|null, want?: {from:number,to:number}|null}} o
   */
  async function load({ projectId = null, want = null, res = 0 } = {}) {
    seq++
    needRes = res
    cancelRetryWaits()
    lastProjectId = projectId
    byId.value = new Map()
    runsById.value = new Map()
    coverage.value = []
    loadingRanges.value = []
    failedRanges.value = []
    tooLargeRanges.value = []
    notice.value = null
    lastSyncMs = null
    lastWant.value = want ?? defaultWant()
    status.value = 'loading'
    await drain()
  }

  /** The view moved: fill what its wanted range is missing (no status change). */
  function ensureRange(want, res = needRes) {
    if (!want) return Promise.resolve()
    if (res < needRes) refreshExpandedRuns(res)
    needRes = res
    const prev = lastWant.value
    if (prev) panDirection = want.from > prev.from + 1000 ? 'newer' : 'older'
    lastWant.value = want
    if (status.value === 'idle' || status.value === 'unavailable') return Promise.resolve()
    return drain()
  }

  /** Retry failed ranges (the view's wanted range is replanned); a first load that failed reloads. */
  function retry() {
    failedRanges.value = []
    if (status.value === 'unavailable') return load({ projectId: lastProjectId, want: lastWant.value, res: needRes })
    notice.value = null
    return drain()
  }

  /** Visibility regain, poll reconnect: events since the last sync may be missed. Silent refetch. */
  function reconcile() {
    if (status.value === 'idle') return Promise.resolve()
    if (status.value === 'unavailable') return load({ projectId: lastProjectId, want: lastWant.value, res: needRes })
    if (status.value === 'loading') return drain()
    coverage.value = invalidateFrom(coverage.value, (lastSyncMs ?? 0) - RECONCILE_MARGIN_MS)
    return drain(true)
  }

  /**
   * Issue #2437: silent reload (history rebuild progressed). Every window turns stale (data stays
   * visible), only the wanted range is refetched now (no status change, notice kept, overlay-touched
   * entries kept); other windows refetch lazily when panned to. Coalesced: one in flight + one trailing.
   */
  function refresh() {
    if (status.value !== 'ready' && status.value !== 'partial') return Promise.resolve()
    if (refreshing) { refreshTrailing = true; return refreshing }
    const p = (async () => {
      do {
        refreshTrailing = false
        if (status.value !== 'ready' && status.value !== 'partial') return
        coverage.value = []
        await drain(true)
      } while (refreshTrailing)
    })().finally(() => { if (refreshing === p) refreshing = null })
    refreshing = p
    return p
  }

  /** Light progress poll; returns the normalized rebuild state or null when unavailable. */
  async function fetchRebuild() {
    try {
      const res = await apiGet('/api/portfolio/history-rebuild')
      return normalizeRebuild(res?.history_rebuild)
    } catch {
      return null
    }
  }

  function setRebuild(next) { historyRebuild.value = next }

  function dismissNotice() { notice.value = null }

  // ---- expanded earlier runs (issue #2537) -----------------------------------------------------------

  const getRun = (id, n) => runsById.value.get(id)?.get(n) ?? null
  const setRun = (id, n, value) => {
    const next = new Map(runsById.value)
    const per = new Map(next.get(id) ?? [])
    if (value) per.set(n, value)
    else per.delete(n)
    if (per.size) next.set(id, per)
    else next.delete(id)
    runsById.value = next
  }
  const expandedList = () => {
    const out = []
    for (const [id, per] of runsById.value) for (const [n, r] of per) out.push({ id, n, r })
    return out
  }
  const expandedStintCount = () => expandedList().reduce((c, x) => c + x.r.stints.length, 0)
  const lru = (list) => [...list].sort((a, b) => a.r.used - b.r.used)

  /** Collapse the least recently used expanded run among `list` (never the one being added). */
  function evictOne(list) {
    const victim = lru(list)[0]
    if (!victim) return false
    setRun(victim.id, victim.n, null)
    return true
  }

  function fetchRun(id, run, res) {
    const params = {
      since: Math.floor(run.startMs / 1000), until: Math.ceil(run.endMs / 1000),
      session_id: id, runs: 'all', resolution_ms: res,
    }
    if (lastProjectId) params.project_id = lastProjectId
    return apiGet('/api/portfolio/stints', { params })
  }

  /**
   * Show the stints of one earlier run (D7): at most 3 per session and 6 per page (least recently used goes
   * first), nothing older than 90 days, and the loaded stints (base + expanded) stay under the cap. One run is
   * ONE request (no bisect). Resolves `{ok, reason?}`.
   */
  async function expandRun(id, number) {
    const entry = byId.value.get(id)
    const run = buildRuns(entry).find((r) => r.number === number && !r.current)
    if (!run) return { ok: false, reason: 'unknown' }
    const have = getRun(id, number)
    if (have) { setRun(id, number, { ...have, used: ++runClock }); return { ok: true } }
    if (!isExpandable(run, alignedNow())) {
      notice.value = { kind: 'info', retry: false, text: `Run ${number} is older than 90 days and cannot be shown.` }
      return { ok: false, reason: 'too_old' }
    }
    const mine = seq
    const sameSession = expandedList().filter((x) => x.id === id)
    if (sameSession.length >= MAX_EXPANDED_PER_SESSION) evictOne(sameSession)
    const all = expandedList()
    if (all.length >= MAX_EXPANDED_PER_PAGE) evictOne(all)
    const res = needRes
    setRun(id, number, { status: 'loading', stints: [], res, startMs: run.startMs, endMs: run.endMs, used: ++runClock })
    try {
      const response = await fetchRun(id, run, res)
      if (mine !== seq || !getRun(id, number)) return { ok: false, reason: 'superseded' }
      const sessionRow = (Array.isArray(response?.sessions) ? response.sessions : []).find((x) => x?.session_id === id)
      const stints = coalesceStints(normalizeSessionStints(sessionRow ?? { stints: [] }, res).stints)
      const used = ++runClock
      setRun(id, number, { status: 'ready', stints, res, startMs: run.startMs, endMs: run.endMs, used })
      // shared cap: base + expanded stints; drop other expanded runs (oldest used first) before refusing
      while (countStints(byId.value) + expandedStintCount() > MAX_LOADED_STINTS) {
        const others = expandedList().filter((x) => !(x.id === id && x.n === number))
        if (!evictOne(others)) break
      }
      if (countStints(byId.value) + expandedStintCount() > MAX_LOADED_STINTS) {
        setRun(id, number, null)
        notice.value = { kind: 'info', retry: false, text: 'Not enough room to show this run. Collapse another run first.' }
        return { ok: false, reason: 'no_room' }
      }
      return { ok: true }
    } catch (e) {
      if (mine !== seq) return { ok: false, reason: 'superseded' }
      setRun(id, number, null)
      const info = errorInfo(e)
      notice.value = {
        kind: 'warn', retry: false,
        text: info.status === 413
          ? `Too many stints in run ${number}, even merged. Pick a project or use a shorter range.`
          : `Could not load run ${number}.`,
      }
      return { ok: false, reason: info.status === 413 ? 'too_large' : 'error' }
    }
  }

  const collapseRun = (id, number) => setRun(id, number, null)

  function collapseAllRuns(id = null) {
    if (id === null) { runsById.value = new Map(); return }
    const next = new Map(runsById.value)
    next.delete(id)
    runsById.value = next
  }

  /** Zoom in: expanded runs fetched coarser than the new need refetch (silently, stale data stays until it lands). */
  function refreshExpandedRuns(res) {
    const mine = seq
    for (const { id, n, r } of expandedList()) {
      if (r.status !== 'ready' || r.res <= res) continue
      fetchRun(id, r, res).then((response) => {
        const cur = getRun(id, n)
        if (mine !== seq || !cur || cur.status !== 'ready') return
        const row = (Array.isArray(response?.sessions) ? response.sessions : []).find((x) => x?.session_id === id)
        setRun(id, n, { ...cur, stints: coalesceStints(normalizeSessionStints(row ?? { stints: [] }, res).stints), res })
      }).catch(() => { /* the coarser data stays; the next zoom step retries */ })
    }
  }

  /**
   * Live `session_reset`: draw the tick and the placeholder now (assumed owner reset, so run + 1), then let a
   * reconcile fetch the authoritative state (an automated reset corrects itself there). Nothing is dropped
   * locally: the track hides stints before the run start, so a wrong guess loses no data. No entry = no-op.
   */
  function applyReset(id, atMs) {
    const e = byId.value.get(id)
    if (!e || !Number.isFinite(atMs)) return
    const run = (e.run ?? 1) + 1
    const map = new Map(byId.value)
    map.set(id, {
      ...e,
      resets: [...(e.resets ?? []), { atMs, kind: 'reset', source: 'owner', boundary: true, run }],
      resetCount: (e.resetCount ?? 0) + 1,
      run,
      runStartMs: atMs,
    })
    byId.value = map
    void reconcile()
  }

  /** Live overlay: record a status transition observed on this page. */
  function recordTransition(id, { prevKey, nextKey, atMs, createdMs = null }) {
    const prev = byId.value.get(id) || {
      createdMs, firstSeenMs: null, hasLifecycle: false, stints: [], overlay: true,
    }
    const next = applyTransition(prev, { prevKey, nextKey, atMs })
    if (next === prev) return
    const map = new Map(byId.value)
    map.set(id, next)
    byId.value = map
    for (const rec of activeRequests) rec.touched.add(id)
  }

  /** A session first seen after load with a stint-type status: open the stint at atMs. */
  function openLive(id, key, atMs, createdMs = null) {
    recordTransition(id, { prevKey: null, nextKey: key, atMs, createdMs })
  }

  function reset() {
    seq++
    cancelRetryWaits()
    status.value = 'idle'
    byId.value = new Map()
    runsById.value = new Map()
    coverage.value = []
    loadingRanges.value = []
    failedRanges.value = []
    tooLargeRanges.value = []
    lastWant.value = null
    needRes = 0
    notice.value = null
    offsetMs.value = 0
    historyRebuild.value = normalizeRebuild(null)
  }

  return {
    runsById, getRun, expandRun, collapseRun, collapseAllRuns, applyReset,
    status, byId, offsetMs, notice, historyRebuild, baseGeneration, coverage, loadingRanges, failedRanges, tooLargeRanges, lastWant,
    alignedNow, floorMs, load, ensureRange, reconcile, refresh, fetchRebuild, setRebuild, retry, dismissNotice,
    recordTransition, openLive, reset,
  }
})
