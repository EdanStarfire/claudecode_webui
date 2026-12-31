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

  async function sendTestJob(message) {
    return apiPost('/api/summarizer/test-job', message ? { message } : {})
  }

  return { status, statusError, jobs, loadStatus, saveSettings, loadJob, sendTestJob }
})
