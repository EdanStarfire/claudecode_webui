import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import { retryDelayMs } from '@/utils/retryAfter'

// Issue #2460 (Portfolio P11): per-session cache of the turns API (#2459) for the turn panel.
// Per session entry {historyId, latest, total, headlines Map(number -> headline), turns Map(number -> full turn),
// status idle|loading|ready|error|gone|unsupported, error, hasMoreBefore, nextBefore, moreLoading}. Entries are replaced
// wholesale (shallowRef Map), least recently used first out at MAX_ENTRIES. Nothing here polls: the controller asks
// for `refresh` when the session record changes. Requests carry an AbortSignal; a newer open / step supersedes.
export const MAX_ENTRIES = 8
export const HEADLINES_PAGE = 20
export const RETRY_TRIES = 3
export const RETRY_DELAY_MS = 2000
const FINAL = new Set(['done', 'error', 'interrupted', 'continued'])
const SESSION_NOT_FOUND = 'Session not found'
const RETRYABLE = new Set(['index_building', 'turns_busy'])

// Issue #2548: an archived run is cached like a session under the key `<sessionId>::<archiveId>`; `runRoutes` remembers
// where to fetch it (the archive turns route is project-scoped). Everything else (open, loadTurn, prefetch, headlines)
// works unchanged on such a key; refresh never runs for one (an archive is closed).
export const runKey = (sessionId, archiveId) => `${sessionId}::${archiveId}`

const errCode = (e) => {
  const d = e?.data?.detail
  return (d && typeof d === 'object' ? d.code : null) ?? e?.data?.code ?? null
}
const isAbort = (e) => e?.name === 'AbortError' || /abort/i.test(e?.message || '')

function blank() {
  return {
    historyId: null, latest: 0, total: 0, headlines: new Map(), turns: new Map(), status: 'idle', error: null,
    hasMoreBefore: false, nextBefore: null, moreLoading: false, waitingOn: null,
  }
}

export const usePortfolioTurnsStore = defineStore('portfolioTurns', () => {
  const entries = shallowRef(new Map())
  const aborts = new Map() // `${sessionId}:${kind}` -> AbortController
  const seqs = new Map() // sessionId -> open sequence
  const runRoutes = new Map() // run key -> {projectId, sessionId, archiveId}

  const entryOf = (id) => entries.value.get(id) || null
  /** Register an archived run and return its cache key (issue #2548). */
  function registerRun(projectId, sessionId, archiveId) {
    const key = runKey(sessionId, archiveId)
    runRoutes.set(key, { projectId, sessionId, archiveId })
    return key
  }
  function put(id, entry) {
    const next = new Map(entries.value)
    next.delete(id) // re-insert = most recently used
    next.set(id, entry)
    while (next.size > MAX_ENTRIES) {
      const oldest = next.keys().next().value
      next.delete(oldest)
      runRoutes.delete(oldest)
      aborts.get(`${oldest}:turn`)?.abort()
    }
    entries.value = next
    return entry
  }
  function patch(id, fields) {
    const cur = entryOf(id)
    if (!cur) return null
    return put(id, { ...cur, ...fields })
  }
  function drop(id) {
    for (const k of [...aborts.keys()]) if (k.startsWith(`${id}:`)) { aborts.get(k).abort(); aborts.delete(k) }
    seqs.delete(id)
    runRoutes.delete(id)
    if (!entries.value.has(id)) return
    const next = new Map(entries.value)
    next.delete(id)
    entries.value = next
  }

  function signalFor(id, kind) {
    aborts.get(`${id}:${kind}`)?.abort()
    const ac = new AbortController()
    aborts.set(`${id}:${kind}`, ac)
    return ac
  }

  /** GET one turns page; 503 index_building / turns_busy are retried (RETRY_TRIES, Retry-After, else fixed backoff). */
  async function fetchPage(id, params, signal) {
    let lastErr = null
    for (let attempt = 1; attempt <= RETRY_TRIES; attempt++) {
      try {
        const run = runRoutes.get(id)
        const url = run
          ? `/api/projects/${encodeURIComponent(run.projectId)}/archives/${encodeURIComponent(run.sessionId)}/${encodeURIComponent(run.archiveId)}/turns`
          : `/api/sessions/${id}/turns`
        return await apiGet(url, { params, signal })
      } catch (e) {
        lastErr = e
        if (isAbort(e) || e?.status !== 503 || !RETRYABLE.has(errCode(e) ?? 'index_building') || attempt === RETRY_TRIES) throw e
        await new Promise((r) => setTimeout(r, retryDelayMs(e, RETRY_DELAY_MS * attempt)))
        if (signal?.aborted) throw lastErr
      }
    }
    throw lastErr
  }

  /** Classify a failure into the entry state. */
  function failure(e, id = null) {
    if (id && runRoutes.has(id)) {
      // an archived run: its own wording, never "session deleted"
      if (e?.status === 404) return { status: 'archive_missing', error: 'This run’s archive no longer exists' }
      if (e?.status === 422 && errCode(e) === 'legacy_format') return { status: 'unsupported', error: 'This archive’s format is not supported' }
      if (e?.status === 503) return { status: 'error', error: 'The archive is still being indexed. Try again in a moment.' }
      return { status: 'error', error: (typeof e?.message === 'string' && e.message) || 'Could not load the archived run' }
    }
    // The turns route answers 404 "Session not found" for an unknown session; any other 404 is a missing route (old Backend)
    if (e?.status === 404 && e?.data?.detail === SESSION_NOT_FOUND) return { status: 'gone', error: 'Session not found' }
    if (e?.status === 422 && errCode(e) === 'legacy_format') return { status: 'unsupported', error: 'History format not supported' }
    return { status: 'error', error: (typeof e?.message === 'string' && e.message) || 'Could not load turns' }
  }

  /** Merge a page into an entry; a changed history_id or a shrunk total starts over. */
  function merged(cur, page, { headlines }) {
    const reset = (cur.historyId && page.history_id && cur.historyId !== page.history_id) || (page.latest_turn < cur.latest)
    const base = reset ? blank() : cur
    const hl = new Map(base.headlines)
    const turns = new Map(base.turns)
    for (const t of page.turns || []) {
      if (headlines) {
        hl.set(t.number, t)
        // issue #2531: a cached non-final full turn that the fresher headline contradicts (e.g. running -> continued) is
        // stale; drop it so every reader falls back to the headline, and loadTurn refetches it when viewed
        const full = turns.get(t.number)
        if (full && !FINAL.has(full.status) && (full.status !== t.status || (full.continued_in ?? null) !== (t.continued_in ?? null))) turns.delete(t.number)
      } else {
        turns.set(t.number, t)
        hl.set(t.number, { ...(hl.get(t.number) || {}), number: t.number, message_id: t.message_id, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in, waiting_on_turn: t.waiting_on_turn ?? null })
      }
    }
    return {
      ...base, historyId: page.history_id ?? base.historyId, latest: page.latest_turn ?? base.latest, total: page.total_turns ?? base.total,
      headlines: hl, turns, status: 'ready', error: null,
      // issue 2599: a page that reaches the latest turn is authoritative; an older headlines page only adds a find
      waitingOn: Number.isFinite(page.waiting_on_turn) ? page.waiting_on_turn
        : (page.turns || []).some((t) => t.number === page.latest_turn) ? null : base.waitingOn ?? null,
    }
  }

  /**
   * Open a session: latest turn (full) and the newest headlines page in parallel. Resolves to the entry (status
   * ready / error / gone / unsupported). A newer open of the same session supersedes this one.
   */
  async function open(id) {
    const seq = (seqs.get(id) || 0) + 1
    seqs.set(id, seq)
    const cur = entryOf(id)
    put(id, { ...(cur || blank()), status: cur?.status === 'ready' ? 'ready' : 'loading', error: null })
    const ac = signalFor(id, 'open')
    try {
      const [full, heads] = await Promise.all([
        fetchPage(id, { limit: 1, view: 'full' }, ac.signal),
        fetchPage(id, { view: 'headlines', limit: HEADLINES_PAGE }, ac.signal),
      ])
      if (seqs.get(id) !== seq) return entryOf(id)
      let e = merged(entryOf(id) || blank(), heads, { headlines: true })
      e = merged(e, full, { headlines: false })
      e.hasMoreBefore = !!heads.has_more_before
      e.nextBefore = heads.next_before ?? null
      return put(id, e)
    } catch (err) {
      if (seqs.get(id) !== seq || isAbort(err)) return entryOf(id)
      return put(id, { ...(entryOf(id) || blank()), ...failure(err, id) })
    }
  }

  /**
   * One turn (full) by number: cached when finished, else one request `before=n+1&limit=1`.
   * Returns the turn or null (superseded / failed; failure is stored on the entry only when `report`).
   */
  async function loadTurn(id, number, { force = false, report = true } = {}) {
    const cur = entryOf(id)
    const have = cur?.turns.get(number)
    if (have && FINAL.has(have.status) && !force) return have
    const ac = signalFor(id, 'turn')
    try {
      const page = await fetchPage(id, { before: number + 1, limit: 1, view: 'full' }, ac.signal)
      const live = entryOf(id)
      if (!live || aborts.get(`${id}:turn`) !== ac) return null
      const turn = (page.turns || []).find((t) => t.number === number) || null
      const next = merged(live, page, { headlines: false })
      next.hasMoreBefore = live.hasMoreBefore
      next.nextBefore = live.nextBefore
      put(id, next)
      return turn
    } catch (err) {
      if (isAbort(err)) return null
      if (report && entryOf(id)) put(id, { ...entryOf(id), turnError: failure(err, id).error })
      return null
    }
  }

  /** Warm the cache for a neighbour (finished turns only; never touches the entry on failure). */
  async function prefetch(id, number) {
    const cur = entryOf(id)
    if (!cur || number < 1 || number > cur.latest || cur.turns.has(number)) return
    const ac = new AbortController()
    try {
      const page = await fetchPage(id, { before: number + 1, limit: 1, view: 'full' }, ac.signal)
      const live = entryOf(id)
      const turn = (page.turns || []).find((t) => t.number === number)
      if (live && turn && FINAL.has(turn.status) && page.history_id === live.historyId) {
        const turns = new Map(live.turns)
        turns.set(number, turn)
        put(id, { ...live, turns })
      }
    } catch { /* best effort */ }
  }

  /** Older headlines page (next_before). */
  async function loadOlderHeadlines(id) {
    const cur = entryOf(id)
    if (!cur || !cur.hasMoreBefore || cur.moreLoading || cur.nextBefore == null) return
    patch(id, { moreLoading: true })
    const ac = signalFor(id, 'older')
    try {
      const page = await fetchPage(id, { view: 'headlines', before: cur.nextBefore, limit: HEADLINES_PAGE }, ac.signal)
      const live = entryOf(id)
      if (!live) return
      const hl = new Map(live.headlines)
      for (const t of page.turns || []) if (!hl.has(t.number)) hl.set(t.number, t)
      put(id, { ...live, headlines: hl, hasMoreBefore: !!page.has_more_before, nextBefore: page.next_before ?? null, moreLoading: false })
    } catch (err) {
      if (!isAbort(err) && entryOf(id)) patch(id, { moreLoading: false })
    }
  }

  /**
   * Live refresh: newest headlines page + the latest full turn only (never a stepped-to older turn).
   * Resolves {entry, newLatest}: `newLatest` is the new latest number when it grew, else null. Errors keep the data.
   */
  async function refresh(id) {
    const cur = entryOf(id)
    if (!cur || cur.status !== 'ready') return { entry: cur, newLatest: null }
    const ac = signalFor(id, 'refresh')
    try {
      const [full, heads] = await Promise.all([
        fetchPage(id, { limit: 1, view: 'full' }, ac.signal),
        fetchPage(id, { view: 'headlines', limit: HEADLINES_PAGE }, ac.signal),
      ])
      const before = entryOf(id)
      if (!before) return { entry: null, newLatest: null }
      const reset = (before.historyId && heads.history_id && before.historyId !== heads.history_id) || heads.latest_turn < before.latest
      let e = merged(before, heads, { headlines: true })
      e = merged(e, full, { headlines: false })
      if (reset) { e.hasMoreBefore = !!heads.has_more_before; e.nextBefore = heads.next_before ?? null }
      const grew = !reset && e.latest > before.latest
      return { entry: put(id, e), newLatest: grew ? e.latest : null, reset }
    } catch (err) {
      if (!isAbort(err) && err?.status === 404 && err?.data?.detail === SESSION_NOT_FOUND) return { entry: put(id, { ...cur, ...failure(err) }), newLatest: null }
      return { entry: entryOf(id), newLatest: null }
    }
  }

  // Issue #2732: a summary arrived / changed / was withdrawn for turn `turn` of the session's CURRENT run. It is applied in place
  // (no refetch, no reorder) and only to a turn whose rule-based headline is the one the summary was written against.
  // Archived runs live under their own keys and are never touched.
  const sameText = (a, b) => String(a ?? '').trim() === String(b ?? '').trim()
  function withSummary(t, ruleHeadline, summary) {
    const h = t?.headline
    if (!h || typeof h !== 'object' || !sameText(h.text, ruleHeadline)) return t
    if (!summary && !h.summary) return t
    const { summary: _old, ...rest } = h
    return { ...t, headline: summary ? { ...rest, summary } : rest }
  }
  function applySummary(id, { turn, rule_headline: ruleHeadline, summary }) {
    const cur = entryOf(id)
    if (!cur || cur.status !== 'ready' || !Number.isFinite(turn)) return
    const hl = cur.headlines.get(turn)
    const full = cur.turns.get(turn)
    const nextHl = hl ? withSummary(hl, ruleHeadline, summary) : hl
    const nextFull = full ? withSummary(full, ruleHeadline, summary) : full
    if (nextHl === hl && nextFull === full) return
    const headlines = new Map(cur.headlines)
    const turns = new Map(cur.turns)
    if (nextHl !== hl) headlines.set(turn, nextHl)
    if (nextFull !== full) turns.set(turn, nextFull)
    put(id, { ...cur, headlines, turns })
  }
  const settingEpoch = ref(0)
  /** The "Use summary headlines" setting changed: off strips every cached summary at once; on drops the cached older full
   * turns (they lack it) and bumps `settingEpoch`, which the open panel answers with a refresh. */
  function onSettingChanged(enabled) {
    const next = new Map()
    for (const [id, e] of entries.value) {
      const headlines = new Map(e.headlines)
      const turns = new Map(e.turns)
      if (enabled) {
        for (const n of [...turns.keys()]) if (n !== e.latest) turns.delete(n)
      } else {
        for (const [n, t] of headlines) headlines.set(n, withSummary(t, t?.headline?.text, null))
        for (const [n, t] of turns) turns.set(n, withSummary(t, t?.headline?.text, null))
      }
      next.set(id, { ...e, headlines, turns })
    }
    entries.value = next
    settingEpoch.value += 1
  }

  function $reset() { for (const ac of aborts.values()) ac.abort(); aborts.clear(); seqs.clear(); runRoutes.clear(); entries.value = new Map() }

  return { entries, settingEpoch, applySummary, onSettingChanged, entryOf, registerRun, open, loadTurn, prefetch, loadOlderHeadlines, refresh, drop, $reset }
})
