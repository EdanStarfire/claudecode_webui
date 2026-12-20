import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import {
  DAY_MS, MARGIN_DAYS, WINDOW_DAYS, applyTransition, computeOffsetMs, normalizeRebuild, normalizeSessionStints,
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
  // Issue #2437: history-rebuild progress (A7 contract); idle when the backend does not send it.
  const historyRebuild = ref(normalizeRebuild(null))
  // Generation of the response the current base came from; the poller refreshes when it differs.
  const baseGeneration = ref(null)
  let seq = 0
  let refreshSeq = 0
  let lastProjectId = null
  let inFlightRefresh = null // Set of session ids whose overlay changed while a refresh is in flight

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
    historyRebuild.value = normalizeRebuild(r.res?.history_rebuild)
    baseGeneration.value = historyRebuild.value.generation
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

  /**
   * Issue #2437: silent reload of the current scope (history rebuild progressed). No status change
   * (no skeleton, no scroll jump); the Map is replaced with the fresh base, except sessions whose
   * live overlay changed while the request was in flight (their local entry is newer). A scope
   * change (load) or a newer refresh makes this response stale.
   */
  async function refresh() {
    if (status.value !== 'ready' && status.value !== 'partial') return
    const mineLoad = seq
    const mine = ++refreshSeq
    const touched = new Set()
    inFlightRefresh = touched
    const partial = status.value === 'partial'
    try {
      const days = partial ? FALLBACK_DAYS : WINDOW_DAYS + MARGIN_DAYS
      const r = await fetchWindow(lastProjectId, days)
      if (mineLoad !== seq || mine !== refreshSeq) return
      const local = byId.value
      const keepNotice = notice.value
      accept(r, lastProjectId, partial)
      notice.value = keepNotice
      if (touched.size) {
        const map = new Map(byId.value)
        for (const id of touched) if (local.has(id)) map.set(id, local.get(id))
        byId.value = map
      }
    } catch {
      // Silent: the previous base stays; the next generation change retries.
    } finally {
      if (inFlightRefresh === touched) inFlightRefresh = null
    }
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
    inFlightRefresh?.add(id)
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
    historyRebuild.value = normalizeRebuild(null)
  }

  return {
    status, byId, offsetMs, windowInfo, notice, historyRebuild, baseGeneration,
    alignedNow, load, reconcile, refresh, fetchRebuild, setRebuild, retry, dismissNotice, recordTransition, openLive, reset,
  }
})
