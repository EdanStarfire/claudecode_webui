<template>
  <AagSection
    kind="completed"
    collapsible
    title="Completed"
    :description="`Follow-ups closed in the last ${store.keepDays} ${store.keepDays === 1 ? 'day' : 'days'}, newest first. Older ones stay on the Follow-ups page.`"
    empty-text="Nothing was completed recently."
    :count="rows.length"
    :status="status"
    @retry="retry"
  >
    <template #actions>
      <label class="aag-keep">
        <span>Keep for</span>
        <select class="aag-keep-select" :value="store.keepDays" :disabled="saving" data-testid="aag-keep-days" @change="changeKeep($event)">
          <option v-for="d in KEEP_DAYS" :key="d" :value="d">{{ d }} {{ d === 1 ? 'day' : 'days' }}</option>
        </select>
      </label>
    </template>
    <AagCompletedRow v-for="f in shown" :key="f.followup_id" :followup="f" :arrived="arrived.has(f.followup_id)" />
    <template #after>
      <p v-if="keepError" class="aag-fu-error" role="alert" data-testid="aag-keep-error">{{ keepError }}</p>
      <button v-if="hidden > 0" type="button" class="aag-btn aag-show-more" data-testid="aag-completed-more" @click="expanded = true">Show {{ hidden }} more</button>
      <button v-else-if="expanded && rows.length > LIMIT" type="button" class="aag-btn aag-show-more" data-testid="aag-completed-less" @click="expanded = false">Show fewer</button>
    </template>
  </AagSection>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import AagSection from './AagSection.vue'
import AagCompletedRow from './AagCompletedRow.vue'
import { useFollowUpsStore } from '@/stores/followups'
import { useUIStore } from '@/stores/ui'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { useArrivalHighlight } from '@/composables/useArrivalHighlight'
import { KEEP_DAYS } from '@/utils/followups'

// Issue #2673 (H4): done and ignored follow-ups, newest close first, five shown. A close moves an item here at once (the store's
// `upsert` keeps the closed list live) with a brief highlight. An item still listed elsewhere (ignored but updated, a reply that
// never arrived) is not listed twice. The keep period is the server-side setting, so it follows the owner across browsers.
const LIMIT = 5
const store = useFollowUpsStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions().followUps
const expanded = ref(false)
const saving = ref(false)
const keepError = ref('')

const closedMs = (f) => {
  const t = Date.parse(f.closed_at || '')
  return Number.isFinite(t) ? t : 0
}
const rows = computed(() =>
  [...store.closed.values()]
    .filter((f) => (f.status === 'done' || f.status === 'ignored') && !store.items.has(f.followup_id))
    .sort((a, b) => closedMs(b) - closedMs(a) || (a.followup_id < b.followup_id ? 1 : -1))
)
const shown = computed(() => (expanded.value ? rows.value : rows.value.slice(0, LIMIT)))
const hidden = computed(() => rows.value.length - shown.value.length)
const arrived = useArrivalHighlight(() => rows.value.map((f) => f.followup_id), () => store.closedStatus === 'loaded')
const status = computed(() => {
  if (uiStore.appDataStatus !== 'loaded') return uiStore.appDataStatus
  return store.closedStatus === 'failed' ? 'failed' : store.closedStatus === 'loaded' ? 'loaded' : 'loading'
})
const retry = () => store.fetchClosed()
async function changeKeep(event) {
  const days = Number(event.target.value)
  saving.value = true
  keepError.value = await store.setKeepDays(days)
  if (keepError.value) event.target.value = String(store.keepDays)
  saving.value = false
}
const loadIfReady = () => { if (uiStore.appDataStatus === 'loaded') store.ensureClosedLoaded() }
onMounted(loadIfReady)
watch(() => uiStore.appDataStatus, loadIfReady)
// A new server day moves the window.
watch(actions.today, (_now, before) => before && store.closedStatus !== 'idle' && store.fetchClosed())
</script>

<style>
.aag-keep { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--pf-muted); }
.aag-keep-select { min-height: 28px; padding: 0 6px; border: 1px solid var(--pf-line); border-radius: 4px; background: var(--pf-card); color: var(--pf-text); font-size: 12px; }
.aag-keep-select:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.aag-show-more { margin-top: 8px; }
@media (pointer: coarse) { .aag-keep-select { min-height: 44px; font-size: 16px; } }
</style>
