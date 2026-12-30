<template>
  <div :id="dialogId" class="pf-fud" role="dialog" :aria-label="`Follow-ups, ${countsText(counts)}`" data-no-step data-testid="followups-dropdown">
    <div class="pf-fud-head">
      <input
        ref="filterEl" v-model="query" type="search" class="pf-fud-filter" data-testid="tray-filter" autocomplete="off" spellcheck="false"
        aria-label="Filter follow-ups by title or action text" placeholder="Filter follow-ups"
      >
      <button type="button" class="pf-fud-close" data-testid="tray-close" aria-label="Close follow-ups" title="Close (Esc)" @click="$emit('close')">×</button>
    </div>
    <p class="pf-sr" role="status" aria-live="polite" data-testid="tray-count-live">{{ liveText }}</p>
    <p class="pf-fud-count" aria-hidden="true" data-testid="fu-count-text">{{ countText }}</p>
    <p v-if="status === 'loading' && !rows.length" class="pf-fud-note" role="status">Loading…</p>
    <p v-else-if="status === 'error'" class="pf-fud-note" role="alert">Could not load follow-ups. <button type="button" class="pf-fud-retry" @click="$emit('retry')">Retry</button></p>
    <p v-else-if="!shown.length" class="pf-fud-note" data-testid="tray-empty">{{ query.trim() ? `Nothing matches “${query.trim()}”.` : 'No follow-ups.' }}</p>
    <template v-for="g in groups" :key="g.key">
      <h4 v-if="g.rows.length" class="pf-fud-h" :data-testid="`fu-group-${g.key}`">{{ g.title }} · {{ g.rows.length }}</h4>
      <ul v-if="g.rows.length" class="pf-fud-list">
        <li v-for="r in g.rows" :key="r.id" class="pf-fud-item">
          <PortfolioFollowupRow
            :row="r" :expanded="expanded.has(r.id)" :marked="focusId === r.id" :now-ms="nowMs" :live-run="liveRun" :runs="runs" :query="query"
            @toggle="toggle(r.id)" @open-turn="(p) => $emit('open-turn', p)"
          />
        </li>
      </ul>
    </template>
    <p v-if="truncated" class="pf-fud-note" data-testid="fu-truncated">Showing the {{ rows.length }} most recently active of {{ total }} follow-ups.</p>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PortfolioFollowupRow from './PortfolioFollowupRow.vue'
import { usePortfolioFollowupsStore } from '@/stores/portfolioFollowups'
import { countsText, filterTrayRows, trayCounts } from '@/utils/portfolioFollowups'

// Issue #2674: the follow-ups tray dropdown (same shell as the resource / link tray: non-modal dialog placed over the panel body by the
// panel, filter on top, Esc closes it through the panel's tray layer). Open follow-ups first, then completed; latest action first in each.
// The filter narrows per keystroke over titles and action text; the input sits outside the list, so typing keeps focus.
// `focusRequest` ({id, token}) opens the tray at one follow-up: it is expanded, scrolled into view and marked.
const props = defineProps({
  sessionId: { type: String, required: true },
  nowMs: { type: Number, default: 0 },
  liveRun: { type: Number, default: null },
  runs: { type: Array, default: () => [] },
  focusRequest: { type: Object, default: null },
  dialogId: { type: String, default: 'pf-tray-dialog' },
})
defineEmits(['close', 'open-turn', 'retry'])
const store = usePortfolioFollowupsStore()
const query = ref('')
const filterEl = ref(null)
const expanded = ref(new Set())
const focusId = ref(null)
const entry = computed(() => store.entryOf(props.sessionId))
const status = computed(() => entry.value?.status || 'loading')
const rows = computed(() => entry.value?.rows || [])
const total = computed(() => entry.value?.total || 0)
const truncated = computed(() => !!entry.value?.truncated)
const counts = computed(() => trayCounts(rows.value))
const shown = computed(() => filterTrayRows(rows.value, query.value))
const groups = computed(() => [
  { key: 'open', title: 'Open', rows: shown.value.filter((r) => r.open) },
  { key: 'completed', title: 'Completed', rows: shown.value.filter((r) => !r.open) },
])
const countText = computed(() => (query.value.trim() ? `${shown.value.length} of ${rows.value.length} follow-ups` : countsText(counts.value)))
function toggle(id) {
  const next = new Set(expanded.value)
  if (!next.delete(id)) next.add(id)
  expanded.value = next
}

// polite announcement of the result count, debounced (300 ms), never per keystroke
const liveText = ref('')
let liveTimer = null
watch([() => shown.value.length, query], () => {
  clearTimeout(liveTimer)
  liveTimer = setTimeout(() => { liveText.value = query.value.trim() ? countText.value : '' }, 300)
})
onBeforeUnmount(() => clearTimeout(liveTimer))

const focusFilter = () => nextTick(() => filterEl.value?.focus({ preventScroll: true }))
function applyFocus() {
  const id = props.focusRequest?.id
  if (!id) { focusFilter(); return }
  query.value = ''
  focusId.value = id
  expanded.value = new Set([...expanded.value, id])
  nextTick(() => {
    const el = filterEl.value?.closest('[data-testid="followups-dropdown"]')?.querySelector(`[data-followup-id="${CSS.escape(id)}"] [data-testid="fu-toggle"]`)
    el?.scrollIntoView?.({ block: 'nearest' })
    el?.focus({ preventScroll: true })
  })
}
onMounted(() => (props.focusRequest?.id ? applyFocus() : focusFilter()))
watch(() => props.focusRequest?.token, applyFocus)
// a typed filter ends the mark of a follow-up opened from a turn
watch(query, () => { focusId.value = null })
</script>

<style scoped>
.pf-fud { position: absolute; z-index: 5; top: 0; left: 0; width: min(480px, 100%); max-height: 100%; overflow: auto; overscroll-behavior: contain; box-sizing: border-box; padding: 8px 10px 10px; border: 1px solid var(--pf-line); border-top: 0; border-radius: 0 0 8px 8px; background: var(--pf-bg); color: var(--pf-text); box-shadow: 0 8px 20px color-mix(in srgb, var(--pf-text) 22%, transparent); }
@media (prefers-reduced-motion: no-preference) { .pf-fud { animation: pf-fud-in 120ms ease-out; } }
@keyframes pf-fud-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
.pf-fud-head { display: flex; gap: 6px; align-items: center; }
.pf-fud-filter { flex: 1; min-width: 0; min-height: 34px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 16px; }
.pf-fud-filter:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-fud-close { width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); border: 1px solid var(--pf-line); border-radius: var(--hdr-btn-radius, 6px); background: var(--pf-card); color: var(--pf-text); font-size: 15px; line-height: 1; cursor: pointer; }
.pf-fud-count { margin: 6px 0 4px; font-size: 12px; color: var(--pf-muted); }
.pf-fud-note { margin: 8px 0; font-size: 13px; color: var(--pf-muted); }
.pf-fud-retry { border: 0; background: none; color: var(--pf-accent); text-decoration: underline; cursor: pointer; padding: 0; }
.pf-fud-h { margin: 8px 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-fud-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.pf-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (max-width: 599.98px) { .pf-fud { width: 100%; border-radius: 0; border-left: 0; border-right: 0; } }
@media (pointer: coarse) { .pf-fud-filter { min-height: 44px; } .pf-fud-close { position: relative; } .pf-fud-close::before { content: ''; position: absolute; left: 50%; top: 50%; width: 44px; height: 44px; transform: translate(-50%, -50%); } }
</style>
