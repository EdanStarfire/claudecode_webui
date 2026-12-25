import { nextTick, onBeforeUnmount, watch } from 'vue'
import { resolutionFor, wantRange } from '@/utils/portfolioWindows'

// Issue #2438 (Portfolio P5): turns view changes into stint requests. The scope's first load (and a scope
// change) runs immediately; view changes are debounced 250 ms trailing with a 600 ms max wait, so a long
// drag still fetches roughly twice a second and the store keeps ONE request in flight. Range buttons
// flush right after the frame.
export const LOADER_DEBOUNCE_MS = 250
export const LOADER_MAX_WAIT_MS = 600

export function usePortfolioWindowLoader({ timeView, stints, scope }) {
  let timer = null
  let firstPendingAt = null

  const currentWant = (floorMs = stints.floorMs()) => wantRange(timeView.visibleRange.value, timeView.nowMs.value, floorMs)

  function cancel() {
    if (timer !== null) clearTimeout(timer)
    timer = null
    firstPendingAt = null
  }
  // Issue #2546: the resolution_ms ladder step for the current zoom (merge gap 1.5 px).
  const currentRes = () => resolutionFor(timeView.scale.value.pxPerMs)

  function flush() {
    cancel()
    stints.ensureRange(currentWant(), currentRes())
  }
  function schedule() {
    const t = Date.now()
    if (firstPendingAt === null) firstPendingAt = t
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(flush, Math.max(0, Math.min(LOADER_DEBOUNCE_MS, firstPendingAt + LOADER_MAX_WAIT_MS - t)))
  }

  watch(
    scope,
    (s) => {
      cancel()
      timeView.repin()
      stints.load({ projectId: s === 'all' ? null : s, want: currentWant(-Infinity), res: currentRes() })
    },
    { immediate: true },
  )
  watch(() => [timeView.visibleRange.value.leftMs, timeView.visibleRange.value.rightMs], schedule)
  // A new ladder step (zoom) refetches what the finer need no longer has; debounced like a pan.
  watch(currentRes, schedule)
  watch(() => timeView.activeRange.value, (key) => { if (key) nextTick(flush) })
  onBeforeUnmount(cancel)

  return { flush, cancel }
}
