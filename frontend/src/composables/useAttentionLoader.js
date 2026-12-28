import { watch } from 'vue'
import { useUIStore } from '@/stores/ui'
import { useAtAGlanceStore } from '@/stores/atAGlance'

// Issue #2633 (At a Glance AG4): loads the fleet attention data once when the page opens and again whenever the app data was
// (re)loaded (reconnect after an eviction, Backend restart): `loadAppData` goes loading -> loaded then. Live changes arrive
// as `attention_changed` events (stores/polling.js), so the page never polls and never asks per session.
export function useAttentionLoader() {
  const uiStore = useUIStore()
  const store = useAtAGlanceStore()
  watch(
    () => uiStore.appDataStatus,
    (status) => { if (status === 'loaded') store.loadAttention() },
    { immediate: true }
  )
}
