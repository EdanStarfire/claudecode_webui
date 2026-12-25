import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { apiGet } from '@/utils/api'

// Issue #2548: the earlier runs of a session for the turn panel's "Previous runs" disclosure, from
// GET /api/portfolio/sessions/{id}/runs (owner-reset boundaries of #2537 joined with the reset archives; no archive
// content is read). Per session {status: loading|ready|error, runs [{number, startedMs, endedMs, archiveId, available,
// reason, turns}] newest first, run, runCount, truncated, error}. `load` never throws. A reset drops the entry.
const finite = (v) => typeof v === 'number' && Number.isFinite(v)

export function normalizeRuns(body) {
  const runs = (Array.isArray(body?.runs) ? body.runs : [])
    .filter((r) => Number.isInteger(r?.number))
    .map((r) => ({
      number: r.number,
      startedMs: finite(r.started_at) ? r.started_at * 1000 : null,
      endedMs: finite(r.ended_at) ? r.ended_at * 1000 : null,
      archiveId: typeof r.archive_id === 'string' && r.archive_id ? r.archive_id : null,
      available: r.available === true && typeof r.archive_id === 'string',
      reason: typeof r.reason === 'string' ? r.reason : null,
      turns: Number.isInteger(r.turns) && r.turns >= 0 ? r.turns : null,
    }))
  return {
    runs,
    run: Number.isInteger(body?.run) && body.run >= 1 ? body.run : runs.length + 1,
    runCount: Number.isInteger(body?.run_count) ? body.run_count : runs.length,
    truncated: body?.truncated === true,
  }
}

export const usePortfolioRunsStore = defineStore('portfolioRuns', () => {
  const entries = shallowRef(new Map())
  const tokens = new Map()
  const entryOf = (id) => entries.value.get(id) || null
  function put(id, value) {
    const next = new Map(entries.value)
    next.set(id, value)
    entries.value = next
  }

  /** Load (or reload) one session's run list. Resolves to the entry; a newer call supersedes an older one. */
  async function load(id, { force = false } = {}) {
    const cur = entryOf(id)
    if (cur && cur.status === 'ready' && !force) return cur
    const token = (tokens.get(id) || 0) + 1
    tokens.set(id, token)
    put(id, { ...(cur || { runs: [], run: 1, runCount: 0, truncated: false }), status: cur?.status === 'ready' ? 'ready' : 'loading', error: null })
    try {
      const body = await apiGet(`/api/portfolio/sessions/${encodeURIComponent(id)}/runs`)
      if (tokens.get(id) !== token) return entryOf(id)
      put(id, { ...normalizeRuns(body), status: 'ready', error: null })
    } catch (e) {
      if (tokens.get(id) !== token) return entryOf(id)
      const gone = e?.status === 404
      put(id, { ...(entryOf(id) || { runs: [], run: 1, runCount: 0, truncated: false }), status: 'error', error: gone ? 'Session not found' : 'Could not load the earlier runs' })
    }
    return entryOf(id)
  }

  function drop(id) {
    tokens.delete(id)
    if (!entries.value.has(id)) return
    const next = new Map(entries.value)
    next.delete(id)
    entries.value = next
  }

  function $reset() { tokens.clear(); entries.value = new Map() }

  return { entries, entryOf, load, drop, $reset }
})
