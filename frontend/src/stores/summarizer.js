import { defineStore } from 'pinia'
import { ref } from 'vue'
import { apiGet, apiPost, apiPut } from '@/utils/api'

// Issue #2723: the hidden summarizer. `status` is the settings page's view of GET /api/summarizer; `jobs` holds the
// latest job of each summarizer session for the debug view (GET /api/summarizer/sessions/{id}/job): the exact message,
// the structured result, errors, tokens and time. Memory only, nothing persisted.
export const useSummarizerStore = defineStore('summarizer', () => {
  const status = ref(null)
  const statusError = ref('')
  const jobs = ref(new Map()) // sessionId -> {state: 'loading'|'ready'|'error', data, error}

  async function loadStatus() {
    try {
      status.value = await apiGet('/api/summarizer')
      statusError.value = ''
    } catch (e) {
      statusError.value = e?.message || 'Could not load the summarizer'
    }
    return status.value
  }

  /** The "Use summary headlines" setting changed elsewhere (event): keep the settings page in step. */
  function onHeadlinesSetting(enabled) {
    if (status.value) status.value = { ...status.value, use_headlines: enabled }
  }

  /** PUT /api/config for the summarizer section (applied without a restart); returns the saved section. */
  async function saveSettings(patch) {
    const data = await apiPut('/api/config', { summarizer: patch })
    await loadStatus()
    return data.config?.summarizer
  }

  function setJob(sessionId, value) {
    jobs.value = new Map(jobs.value).set(sessionId, value)
  }

  async function loadJob(sessionId) {
    if (!sessionId) return
    const prior = jobs.value.get(sessionId)
    if (!prior?.data) setJob(sessionId, { state: 'loading', data: null, error: '' })
    try {
      const data = await apiGet(`/api/summarizer/sessions/${sessionId}/job`)
      setJob(sessionId, { state: 'ready', data, error: '' })
    } catch (e) {
      setJob(sessionId, { state: 'error', data: prior?.data || null, error: e?.message || 'Could not load the job' })
    }
  }

  /** The latest job of a session when it is the one of `messageId` (empty = any); null for another job or none. */
  function jobFor(sessionId, messageId = '') {
    const job = jobs.value.get(sessionId)?.data?.job || null
    const id = job?.message?.message_id
    return job && messageId && id && id !== messageId ? null : job
  }

  async function sendTestJob(message) {
    return apiPost('/api/summarizer/test-job', message ? { message } : {})
  }

  // Issue #2724: the comparison page (Settings). `rows` are the stored jobs newest first, `stats` the totals.
  const rows = ref([])
  const rowsState = ref('idle') // idle | loading | ready | error
  const rowsError = ref('')
  const hasMore = ref(false)
  const stats = ref(null)
  const statsError = ref('')
  const debugByJob = ref(new Map()) // job id -> {state, input, rawOutput, error}
  const PAGE = 25
  let rowsSeq = 0

  async function loadRows({ more = false, status = null, unmarked = false } = {}) {
    const seq = ++rowsSeq
    rowsState.value = 'loading'
    const q = new URLSearchParams({ limit: String(PAGE) })
    if (more && rows.value.length) q.set('before', String(rows.value[rows.value.length - 1].ts))
    if (status) q.set('status', status)
    if (unmarked) q.set('unmarked', 'true')
    try {
      const data = await apiGet(`/api/summarizer/jobs?${q}`)
      if (seq !== rowsSeq) return // a newer request superseded this one
      rows.value = more ? [...rows.value, ...data.jobs] : data.jobs
      hasMore.value = data.jobs.length === PAGE
      rowsState.value = 'ready'
      rowsError.value = ''
    } catch (e) {
      if (seq !== rowsSeq) return
      rowsState.value = 'error'
      rowsError.value = e?.message || 'Could not load the jobs'
    }
  }

  async function loadStats(days = 14) {
    try {
      stats.value = await apiGet(`/api/summarizer/stats?days=${days}`)
      statsError.value = ''
    } catch (e) {
      statsError.value = e?.message || 'Could not load the totals'
    }
  }

  /** Good / Bad / null for one row; the row changes at once and returns to its old mark when the save fails. */
  async function setMark(jobId, mark) {
    const before = rows.value.find((r) => r.job_id === jobId)?.mark ?? null
    const apply = (value) => { rows.value = rows.value.map((r) => (r.job_id === jobId ? { ...r, mark: value } : r)) }
    apply(mark)
    try {
      await apiPut(`/api/summarizer/jobs/${jobId}/mark`, { mark })
    } catch (e) {
      apply(before)
      throw e
    }
  }

  /** Right / Wrong / null for one ask (issue #2731); separate from the row's own mark, same optimistic rule. */
  async function setAskMark(jobId, index, mark) {
    const before = rows.value.find((r) => r.job_id === jobId)?.ask_marks ?? []
    const apply = (marks) => { rows.value = rows.value.map((r) => (r.job_id === jobId ? { ...r, ask_marks: marks } : r)) }
    apply(before.map((m, i) => (i === index ? mark : m)))
    try {
      await apiPut(`/api/summarizer/jobs/${jobId}/asks/${index}/mark`, { mark })
    } catch (e) {
      apply(before)
      throw e
    }
  }

  function setDebug(jobId, value) {
    debugByJob.value = new Map(debugByJob.value).set(jobId, value)
  }

  async function loadDebug(jobId) {
    setDebug(jobId, { state: 'loading', input: '', rawOutput: '', error: '' })
    try {
      const data = await apiGet(`/api/summarizer/jobs/${jobId}/debug`)
      setDebug(jobId, { state: 'ready', input: data.input || '', rawOutput: data.raw_output || '', error: '' })
    } catch (e) {
      setDebug(jobId, { state: 'error', input: '', rawOutput: '', error: e?.status === 404 ? 'No longer kept (the debug view is off, or newer jobs pushed it out).' : e?.message || 'Could not load' })
    }
  }

  return {
    status, statusError, jobs, loadStatus, saveSettings, loadJob, jobFor, sendTestJob,
    rows, rowsState, rowsError, hasMore, stats, statsError, debugByJob, loadRows, loadStats, setMark, setAskMark, loadDebug,
  }
})
