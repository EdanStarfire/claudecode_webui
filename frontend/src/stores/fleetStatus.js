import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/utils/api'
import { QUIET_DEFAULT, validQuietMinutes } from '@/utils/fleetStatus'

// Issue #2681: fleet activity for the At a Glance status line. ONE small request (GET /api/fleet-status: last activity and turn
// start per session, the quiet threshold), refreshed every REFRESH_MS while the page is visible; seconds are counted locally in
// between. The request count never grows with the number of sessions. Session states come from the session store (live events).
export const REFRESH_MS = 15000

export const useFleetStatusStore = defineStore('fleetStatus', () => {
  const activity = ref(new Map()) // session id -> { last_activity_at, processing_since } (epoch seconds)
  const thresholdMin = ref(QUIET_DEFAULT)
  const status = ref('idle') // idle | loading | loaded | failed
  const skewMs = ref(0) // browser clock minus server clock at the last response
  let inFlight = null
  let ticket = 0

  async function load() {
    if (inFlight) return inFlight
    const mine = ++ticket
    if (status.value !== 'loaded') status.value = 'loading'
    inFlight = (async () => {
      try {
        const data = await api.get('/api/fleet-status')
        if (mine !== ticket || !Array.isArray(data?.sessions)) throw new Error('Unexpected fleet status response')
        activity.value = new Map(data.sessions.map((e) => [e.session_id, e]))
        if (validQuietMinutes(data.quiet_threshold_minutes)) thresholdMin.value = data.quiet_threshold_minutes
        if (Number.isFinite(data.generated_at)) skewMs.value = Date.now() - data.generated_at * 1000
        status.value = 'loaded'
      } catch {
        // Keep the last numbers: a failed refresh only makes the activity times older.
        if (status.value !== 'loaded') status.value = 'failed'
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }

  /** Persist the threshold (server-side setting, applies at once). Returns an error text or ''. */
  async function setThreshold(minutes) {
    if (!validQuietMinutes(minutes)) return 'Enter a whole number of minutes from 1 to 120.'
    try {
      await api.put('/api/config', { at_a_glance: { quiet_threshold_minutes: minutes } })
    } catch (error) {
      return error?.message || 'The setting could not be saved.'
    }
    thresholdMin.value = minutes
    return ''
  }

  return { activity, thresholdMin, status, skewMs, load, setThreshold }
})
