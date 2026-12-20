import { onBeforeUnmount, onMounted, watch } from 'vue'

// Issue #2437 (P4.5): bounded progress poll for the automatic history rebuild. Polls the light
// endpoint every POLL_MS only while the rebuild is running, the page is mounted and visible (the
// Portfolio is otherwise poll-free). A changed `generation` triggers one silent refresh of the
// stints; running -> idle triggers one final refresh. Errors are swallowed (indicator unchanged).
export const POLL_MS = 5000

export function usePortfolioHistoryRebuild(stints, { pollMs = POLL_MS } = {}) {
  let timer = null
  let mounted = false
  let busy = false

  const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible'
  const stop = () => { if (timer !== null) { clearInterval(timer); timer = null } }

  async function tick() {
    if (busy || !mounted || !visible()) return
    busy = true
    try {
      const wasRunning = stints.historyRebuild.state === 'running'
      const next = await stints.fetchRebuild()
      if (!mounted || next === null) return
      const changed = next.generation !== null && next.generation !== stints.baseGeneration
      stints.setRebuild(next)
      if (changed || (wasRunning && next.state === 'idle')) await stints.refresh()
    } finally {
      busy = false
    }
  }

  function sync() {
    const run = mounted && visible() && stints.historyRebuild.state === 'running'
    if (!run) return stop()
    if (timer === null) timer = setInterval(tick, pollMs)
  }

  function onVisibility() {
    sync()
    if (timer !== null) tick()
  }

  const stopState = watch(() => stints.historyRebuild.state, sync)

  onMounted(() => {
    mounted = true
    document.addEventListener('visibilitychange', onVisibility)
    sync()
  })
  onBeforeUnmount(() => {
    mounted = false
    stop()
    stopState()
    document.removeEventListener('visibilitychange', onVisibility)
  })
}
