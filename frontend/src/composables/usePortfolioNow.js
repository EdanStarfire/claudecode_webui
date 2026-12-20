import { onMounted, onUnmounted, ref } from 'vue'

// One shared "now" for all Portfolio rows (issue #2429): a single 60 s interval, created for the
// first subscriber and cleared with the last; refreshed when the tab becomes visible again.
export const TICK_MS = 60000
const now = ref(Date.now())
let subscribers = 0
let timer = null

function refresh() { now.value = Date.now() }
function onVisible() { if (document.visibilityState === 'visible') refresh() }

export function usePortfolioNow() {
  onMounted(() => {
    if (subscribers++ === 0) {
      refresh()
      timer = setInterval(refresh, TICK_MS)
      document.addEventListener('visibilitychange', onVisible)
    }
  })
  onUnmounted(() => {
    if (--subscribers === 0) {
      clearInterval(timer)
      timer = null
      document.removeEventListener('visibilitychange', onVisible)
    }
  })
  return { now }
}
