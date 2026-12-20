import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import {
  DAY_MS, MARGIN_DAYS, WINDOW_DAYS, applyTransition, computeOffsetMs, normalizeSessionStints,
} from '@/utils/portfolioTimeline'

// Issue #2436 (Portfolio P4): stint history for the timeline track from GET /api/portfolio/stints
// (#2430) plus a live overlay of transitions this page observed. No polling: the base is refetched
// only by load() (scope change, Retry) and reconcile() (tab visible again, poll-transport reconnect).
// status: idle | loading | ready | unavailable | partial (413 retried with a shorter window).
export const FALLBACK_DAYS = 7

function errorInfo(e) {
  const detail = e?.data?.detail
  const code = detail && typeof detail === 'object' ? detail.code : null
  return { status: typeof e?.status === 'number' ? e.status : null, code }
}

export const usePortfolioStintsStore = defineStore('portfolioStints', () => {
  const status = ref('idle')
  // sessionId -> {createdMs, firstSeenMs, hasLifecycle, stints[]}; replaced wholesale, never mutated.
  const byId = shallowRef(new Map())
  const offsetMs = ref(0)
  const windowInfo = ref(null) // {sinceMs, untilMs, days}
  const notice = ref(null) // {kind: 'info'|'warn', text, retry: boolean}
  let seq = 0
  let lastProjectId = null

  /** Server-aligned now (AC9): the client clock only supplies elapsed time between server syncs. */
  function alignedNow() { return Date.now() + offsetMs.value }

  async function fetchWindow(projectId, days) {
    const tSend = Date.now()
    const untilMs = tSend + offsetMs.value
    const sinceMs = untilMs - days * DAY_MS
    const params = { since: Math.floor(sinceMs / 1000), until: Math.ceil(untilMs / 1000) }
    if (projectId) params.project_id = projectId
    const res = await apiGet('/api/portfolio/stints', { params })
    const tRecv = Date.now()
    return { res, tSend, tRecv, sinceMs, untilMs, days }
  }

  function accept(r, projectId, partial) {
    const map = new Map()
    for (const s of Array.isArray(r.res?.sessions) ? r.res.sessions : []) {
      if (s?.session_id) map.set(s.session_id, normalizeSessionStints(s))
    }
    byId.value = map
    offsetMs.value = computeOffsetMs(r.res?.server_time, r.tSend, r.tRecv)
    windowInfo.value = { sinceMs: r.res?.since ? r.res.since * 1000 : r.sinceMs, untilMs: r.untilMs, days: r.days }
    status.value = partial ? 'partial' : 'ready'
    lastProjectId = projectId
  }

  /**
   * @param {{projectId?: string|null, keep?: boolean}} o keep: reconcile (keep showing the old base
   *   while refetching); otherwise the previous scope's data is dropped first.
   */
  async function load({ projectId = null, keep = false } = {}) {
    const mine = ++seq
    lastProjectId = projectId
    if (!keep) { byId.value = new Map(); notice.value = null }
    status.value = 'loading'
    const days = WINDOW_DAYS + MARGIN_DAYS
    try {
      const r = await fetchWindow(projectId, days)
      if (mine !== seq) return
      accept(r, projectId, false)
      notice.value = null
    } catch (e) {
      if (mine !== seq) return
      const { status: http, code } = errorInfo(e)
      if (http === 413 && !projectId) {
        try {
          const r = await fetchWindow(projectId, FALLBACK_DAYS)
          if (mine !== seq) return
          accept(r, projectId, true)
          notice.value = {
            kind: 'info', retry: false,
            text: `Showing the last ${FALLBACK_DAYS} days: too many stints for ${days} days. Pick a project to see more.`,
          }
          return
        } catch (e2) {
          if (mine !== seq) return
          fail(errorInfo(e2), keep)
          return
        }
      }
      fail({ status: http, code }, keep)
    }
  }

  function fail({ status: http, code }, keep = false) {
    if (!keep) { byId.value = new Map(); windowInfo.value = null }
    if (http === 413) {
      status.value = 'unavailable'
      notice.value = {
        kind: 'warn', retry: false,
        text: 'Too many stints to show for this project and window. Rows remain usable.',
      }
      return
    }
    status.value = 'unavailable'
    notice.value = {
      kind: 'warn', retry: true,
      text: code === 'audit_unavailable' ? 'Timeline data unavailable (audit not available).' : 'Timeline data unavailable.',
    }
  }

  /** Refetch the base for the current scope (visibility regain, poll reconnect). Replaces overlay. */
  function reconcile() {
    if (status.value === 'idle') return Promise.resolve()
    return load({ projectId: lastProjectId, keep: true })
  }

  function retry() { return load({ projectId: lastProjectId }) }
  function dismissNotice() { notice.value = null }

  /** Live overlay: record a status transition observed on this page. */
  function recordTransition(id, { prevKey, nextKey, atMs, createdMs = null }) {
    const prev = byId.value.get(id) || {
      createdMs, firstSeenMs: null, hasLifecycle: false, stints: [],
    }
    const next = applyTransition(prev, { prevKey, nextKey, atMs })
    if (next === prev) return
    const map = new Map(byId.value)
    map.set(id, next)
    byId.value = map
  }

  /** A session first seen after load with a stint-type status: open the stint at atMs. */
  function openLive(id, key, atMs, createdMs = null) {
    recordTransition(id, { prevKey: null, nextKey: key, atMs, createdMs })
  }

  function reset() {
    seq++
    status.value = 'idle'
    byId.value = new Map()
    notice.value = null
    windowInfo.value = null
    offsetMs.value = 0
  }

  return {
    status, byId, offsetMs, windowInfo, notice,
    alignedNow, load, reconcile, retry, dismissNotice, recordTransition, openLive, reset,
  }
})
