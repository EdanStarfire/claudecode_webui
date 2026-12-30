import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/utils/api'

// Issue #2638 (At a Glance AG10): schedule health of all projects. One request (GET /api/schedule-health) holds the problem
// schedules and the total; the schedule_updated / schedule_execution events only mark it stale (debounced refetch), and the page
// reloads it after a reconnect. Only active while the section is mounted. Texts from the backend are shown as plain text.
const REFETCH_MS = 600
const HISTORY_LIMIT = 10

export const useScheduleHealthStore = defineStore('scheduleHealth', () => {
  const total = ref(0)
  const nextRun = ref(null) // epoch seconds of the next active schedule run (issue #2681), null when none
  const problems = ref([])
  const status = ref('idle') // idle | loading | loaded | failed
  const history = ref(new Map()) // schedule_id -> { status: 'loading'|'loaded'|'failed', items: [] }
  const resuming = ref(new Set())
  let active = 0
  let timer = null
  let inFlight = null
  let again = false

  async function load() {
    if (inFlight) {
      again = true
      return inFlight
    }
    if (status.value !== 'loaded') status.value = 'loading'
    inFlight = (async () => {
      try {
        const data = await api.get('/api/schedule-health')
        total.value = Number(data?.total) || 0
        problems.value = Array.isArray(data?.problems) ? data.problems : []
        nextRun.value = Number.isFinite(data?.next_run) ? data.next_run : null
        status.value = 'loaded'
      } catch {
        status.value = 'failed'
      } finally {
        inFlight = null
      }
      if (again) {
        again = false
        return load()
      }
    })()
    return inFlight
  }

  /** `loadNow = false`: the caller loads once the app data is there (one request on a cold load). */
  function activate(loadNow = true) {
    active += 1
    if (loadNow && (active === 1 || status.value === 'idle' || status.value === 'failed')) load()
  }
  function deactivate() {
    active = Math.max(0, active - 1)
    if (!active) clearTimeout(timer)
  }

  /** Called by the schedule events: refetch shortly (bursts collapse into one request). */
  function onScheduleChanged() {
    if (!active) return
    clearTimeout(timer)
    timer = setTimeout(load, REFETCH_MS)
  }

  async function loadHistory(entry) {
    const next = new Map(history.value)
    next.set(entry.schedule_id, { status: 'loading', items: next.get(entry.schedule_id)?.items || [] })
    history.value = next
    let result
    try {
      const data = await api.get(
        `/api/legions/${entry.project_id}/schedules/${entry.schedule_id}/history?limit=${HISTORY_LIMIT}`
      )
      result = { status: 'loaded', items: data?.executions || [] }
    } catch {
      result = { status: 'failed', items: [] }
    }
    history.value = new Map(history.value).set(entry.schedule_id, result)
  }

  /** Resume a schedule; resolves to { ok, message } so the caller can say what happened. */
  async function resume(entry) {
    resuming.value = new Set(resuming.value).add(entry.schedule_id)
    try {
      await api.post(`/api/legions/${entry.project_id}/schedules/${entry.schedule_id}/resume`)
      load()
      return { ok: true }
    } catch (e) {
      return { ok: false, message: e?.message || 'request failed' }
    } finally {
      const next = new Set(resuming.value)
      next.delete(entry.schedule_id)
      resuming.value = next
    }
  }

  return { total, nextRun, problems, status, history, resuming, load, activate, deactivate, onScheduleChanged, loadHistory, resume }
})
