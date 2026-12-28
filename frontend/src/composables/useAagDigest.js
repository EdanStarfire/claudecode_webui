import { onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '@/utils/api'

// Issue #2639 (At a Glance AG11): the "Last 24 hours" digest. One request (GET /api/digest) loaded when the page mounts,
// refreshed every REFRESH_MS while the page is visible and at once when it becomes visible again. A hidden page never
// requests. A failed request leaves no stale numbers: the strip says they are unavailable.
export const REFRESH_MS = 60000

export function useAagDigest() {
  const digest = ref(null)
  const status = ref('loading') // 'loading' | 'loaded' | 'failed'
  let timer = null
  let ticket = 0
  let inFlight = false
  let alive = true

  async function load() {
    if (inFlight) return
    inFlight = true
    const mine = ++ticket
    try {
      const data = await api.get('/api/digest')
      if (!alive || mine !== ticket) return
      if (!data || typeof data !== 'object' || !('turns_to_review' in data)) throw new Error('Unexpected digest response')
      digest.value = data
      status.value = 'loaded'
    } catch (error) {
      if (!alive || mine !== ticket) return
      console.error('Failed to load the At a Glance digest:', error)
      digest.value = null
      status.value = 'failed'
    } finally {
      inFlight = false
    }
  }

  function stopTimer() {
    clearInterval(timer)
    timer = null
  }
  function startTimer() {
    stopTimer()
    timer = setInterval(load, REFRESH_MS)
  }
  function onVisibility() {
    if (document.hidden) {
      stopTimer()
    } else {
      load()
      startTimer()
    }
  }

  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibility)
    if (!document.hidden) {
      load()
      startTimer()
    }
  })
  onBeforeUnmount(() => {
    alive = false
    stopTimer()
    document.removeEventListener('visibilitychange', onVisibility)
  })

  return { digest, status, reload: load }
}
