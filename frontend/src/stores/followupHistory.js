import { defineStore } from 'pinia'
import { ref } from 'vue'
import { apiGet } from '@/utils/api'
import { DEFAULT_PERIOD, appendRows } from '@/utils/followupHistory'

// Issue #2675: data of the Follow-ups page. Report = ONE request (`GET /api/followups/report`), All = ONE request per filter change
// (`GET /api/followups/actions?order=latest`, one page of 50, more pages on demand), history of one row only when it is expanded. No per-session
// request, whatever the number of sessions. Never throws; a newer request supersedes an older one. `followup_updated` refetches the
// visible view (debounced) while the page is mounted (`watching`).
const PAGE = 50
const REFRESH_MS = 600

export const useFollowupHistoryStore = defineStore('followupHistory', () => {
  const report = ref(null)
  const reportStatus = ref('idle') // idle | loading | ready | error | unavailable
  const rows = ref([])
  const total = ref(0)
  const period = ref(null) // {start_ts, end_ts, start, end} of the loaded list
  const listStatus = ref('idle') // idle | loading | ready | error
  const moreLoading = ref(false)
  const watching = ref(false)
  const histories = ref(new Map()) // followup_id -> {status, history}
  let reportToken = 0
  let listToken = 0
  let timer = null
  let last = { view: 'report', days: DEFAULT_PERIOD, filters: {} }

  async function loadReport(days, { silent = false } = {}) {
    const token = ++reportToken
    if (!silent) report.value = null // another period: never show the numbers of the previous one
    if (!silent || !report.value) reportStatus.value = 'loading'
    try {
      const body = await apiGet('/api/followups/report', { params: { days } })
      if (token !== reportToken) return
      report.value = body
      reportStatus.value = 'ready'
    } catch (e) {
      if (token !== reportToken) return
      if (e?.status === 503) { report.value = null; reportStatus.value = 'unavailable' } else if (!silent || !report.value) reportStatus.value = 'error'
    }
  }

  const listParams = (days, f, offset) => ({
    days, limit: PAGE, offset, order: 'latest',
    ...(f.q?.trim() ? { [f.field || 'q']: f.q.trim() } : {}),
    ...(f.status?.length && f.status.length < 5 ? { status: f.status.join(',') } : {}),
    ...(f.direction ? { direction: f.direction } : {}),
  })

  async function loadList(days, filters, { silent = false } = {}) {
    const token = ++listToken
    if (!silent) { listStatus.value = 'loading'; rows.value = [] }
    try {
      const body = await apiGet('/api/followups/actions', { params: listParams(days, filters, 0) })
      if (token !== listToken) return
      rows.value = body.followups || []
      total.value = body.total ?? rows.value.length
      period.value = { start_ts: body.start_ts, end_ts: body.end_ts, start: body.start, end: body.end }
      listStatus.value = 'ready'
      if (!silent) histories.value = new Map()
      else for (const r of rows.value) if (histories.value.has(r.followup_id)) loadHistory(r, { force: true }) // expanded rows stay current
    } catch {
      if (token === listToken) listStatus.value = 'error'
    }
  }

  async function loadMore() {
    if (moreLoading.value || rows.value.length >= total.value) return
    const token = listToken
    moreLoading.value = true
    try {
      const body = await apiGet('/api/followups/actions', { params: listParams(last.days, last.filters, rows.value.length) })
      if (token === listToken) { rows.value = appendRows(rows.value, body.followups || []); total.value = body.total ?? total.value }
    } catch { /* the button stays; retry by pressing it again */ } finally { moreLoading.value = false }
  }

  async function loadHistory(row, { force = false } = {}) {
    const id = row.followup_id
    const have = histories.value.get(id)
    if (have && have.status !== 'error' && !force) return
    const put = (v) => { const m = new Map(histories.value); m.set(id, v); histories.value = m }
    if (!have || !force) put({ status: 'loading', history: [] })
    try {
      const body = await apiGet(`/api/sessions/${encodeURIComponent(row.session_id)}/followups/${encodeURIComponent(id)}/history`)
      put({ status: 'ready', history: Array.isArray(body?.history) ? body.history : [] })
    } catch {
      put({ status: 'error', history: [] })
    }
  }

  /** Load what the page shows: the report, or the list for the filters. */
  function load(view, days, filters = {}) {
    last = { view, days, filters }
    return view === 'all' ? loadList(days, filters) : loadReport(days)
  }
  function refresh() {
    return last.view === 'all' ? loadList(last.days, last.filters, { silent: true }) : loadReport(last.days, { silent: true })
  }
  /** A follow-up changed: refresh the shown view once things settle. */
  function onUpdated() {
    if (!watching.value) return
    clearTimeout(timer)
    timer = setTimeout(() => { timer = null; refresh() }, REFRESH_MS)
  }
  function $reset() {
    clearTimeout(timer)
    report.value = null; reportStatus.value = 'idle'; rows.value = []; total.value = 0; period.value = null
    listStatus.value = 'idle'; histories.value = new Map(); watching.value = false
    reportToken++; listToken++
  }

  return { report, reportStatus, rows, total, period, listStatus, moreLoading, watching, histories, load, loadMore, loadHistory, refresh, onUpdated, $reset }
})
