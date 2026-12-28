import { onBeforeUnmount, ref, watch } from 'vue'

export const ARRIVAL_MS = 3000

/**
 * Issue #2632: ids that appeared in the list after it first settled, for `ARRIVAL_MS`. Nothing is highlighted on the first
 * load (`ready()` false until the app data is loaded). The highlight is a hint only: counts and the badge change too.
 * @returns {import('vue').Ref<Set<string>>}
 */
export function useArrivalHighlight(getIds, ready) {
  const arrived = ref(new Set())
  const timers = new Map()
  let known = null
  watch(
    () => [ready(), getIds()],
    ([isReady, ids]) => {
      if (!isReady) return
      if (known === null) { known = new Set(ids); return }
      for (const id of ids) {
        if (known.has(id)) continue
        arrived.value = new Set(arrived.value).add(id)
        clearTimeout(timers.get(id))
        timers.set(id, setTimeout(() => {
          const next = new Set(arrived.value)
          next.delete(id)
          arrived.value = next
          timers.delete(id)
        }, ARRIVAL_MS))
      }
      known = new Set(ids)
    },
    { immediate: true }
  )
  onBeforeUnmount(() => { for (const t of timers.values()) clearTimeout(t) })
  return arrived
}
