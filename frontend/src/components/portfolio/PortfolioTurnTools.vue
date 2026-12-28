<template>
  <section aria-labelledby="pf-tools-h" data-testid="turn-tools">
    <h4 id="pf-tools-h">Tool calls · {{ total }}</h4>
    <button type="button" class="pf-sum" :aria-expanded="open ? 'true' : 'false'" aria-controls="pf-toollist" data-testid="turn-tools-toggle" @click="open = !open">
      <span class="pf-ar" aria-hidden="true">{{ open ? '▾' : '▸' }}</span>
      <b>{{ open ? 'Hide' : 'Show' }} {{ total }} tool calls</b>
      <span class="pf-chips">{{ breakdown }}</span>
    </button>
    <ul v-if="open" id="pf-toollist" class="pf-toollist" data-no-step>
      <li v-for="(c, i) in calls" :id="c.tool_use_id ? `pf-row-${c.tool_use_id}` : null" :key="c.tool_use_id || i" :class="{ 'pf-hit': c.tool_use_id && c.tool_use_id === hitId }">
        <button
          v-if="expandable(c)" type="button" class="pf-row" :aria-expanded="shown[c.tool_use_id] ? 'true' : 'false'" :aria-controls="`pf-td-${c.tool_use_id}`"
          data-testid="turn-tool-toggle" @click="toggle(c)"
        >
          <span class="pf-ar" aria-hidden="true">{{ shown[c.tool_use_id] ? '▾' : '▸' }}</span>
          <b>{{ c.name }}</b><code :title="c.summary">{{ c.summary }}</code>
          <span v-if="answered[c.tool_use_id]" class="pf-chip" data-testid="turn-tool-answered">{{ answered[c.tool_use_id].state === 'answered' ? 'answered' : 'not answered' }}</span>
          <span class="pf-st" :class="{ 'pf-bad': c.is_error }"><span aria-hidden="true">{{ info(c).glyph }}</span><span class="pf-sr"> {{ info(c).label }}</span></span>
        </button>
        <div v-else class="pf-row pf-static"><b>{{ c.name }}</b><code :title="c.summary">{{ c.summary }}</code></div>
        <PortfolioToolDetail
          v-if="expandable(c) && shown[c.tool_use_id]" :id="`pf-td-${c.tool_use_id}`" :call="c" :entry="entryOf(c)" :answered-view="answered[c.tool_use_id] || null"
          @retry="retry(c)" @open-session="$emit('open-session', c.tool_use_id)"
        />
      </li>
      <li v-if="more > 0" class="pf-more">{{ more }} more not shown</li>
    </ul>
  </section>
</template>

<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue'
import PortfolioToolDetail from './tooldetail/PortfolioToolDetail.vue'
import { usePortfolioToolCallsStore } from '@/stores/portfolioToolCalls'
import { statusInfo } from '@/utils/portfolioToolDetail'
import { toolBreakdown } from '@/utils/portfolioTurns'

// Issue #2460: collapsed tool call list (call order, name + one-line summary). Issue #2563: every listed call expands in place
// (a button row, Enter / Space) to its detail, fetched on the first expand through the bounded detail store; several rows may
// stay open. `detailBase` is the turn's detail route prefix (`.../turns/{n}/tool-calls`), null when the detail cannot be
// fetched (no route). An AskUserQuestion call with an answered view opens that view straight from the turn (no fetch).
const props = defineProps({
  calls: { type: Array, required: true }, totalCount: { type: Number, default: null }, truncated: { type: Boolean, default: false },
  // issue #2568: tool_use_id -> answered view of an AskUserQuestion call
  answered: { type: Object, default: () => ({}) },
  detailBase: { type: String, default: null },
  // issue #2618: a search hit in a call: opens the list and the row (`token` changes per hit); `field` tool_name only outlines the row
  reveal: { type: Object, default: null },
})
defineEmits(['open-session'])
const store = usePortfolioToolCallsStore()
const open = ref(false)
const shown = reactive({})
const total = computed(() => (Number.isFinite(props.totalCount) ? props.totalCount : props.calls.length))
const more = computed(() => (props.truncated ? Math.max(0, total.value - props.calls.length) : 0))
const breakdown = computed(() => toolBreakdown(props.calls))
const info = (c) => statusInfo(c.status)
const expandable = (c) => !!c.tool_use_id && (!!props.answered[c.tool_use_id] || !!props.detailBase)
const urlOf = (c) => `${props.detailBase}/${encodeURIComponent(c.tool_use_id)}`
// a finished call refreshes its open detail: the revision changes with the turn refresh (no polling)
const revOf = (c) => `${c.status}|${c.completed_at ?? ''}`
const keyOf = (c) => urlOf(c)
const needsFetch = (c) => !props.answered[c.tool_use_id] && !!props.detailBase
function toggle(c) {
  shown[c.tool_use_id] = !shown[c.tool_use_id]
  if (shown[c.tool_use_id] && needsFetch(c)) store.request(keyOf(c), urlOf(c), revOf(c))
}
const entryOf = (c) => (needsFetch(c) ? store.entryOf(keyOf(c)) : null)
watch(() => props.calls.map((c) => `${c.tool_use_id}:${revOf(c)}`).join('\n'), () => {
  for (const c of props.calls) if (shown[c.tool_use_id] && needsFetch(c)) store.request(keyOf(c), urlOf(c), revOf(c))
})
const retry = (c) => store.retry(keyOf(c), urlOf(c))
const hitId = ref('')
watch(() => props.reveal?.token, () => {
  const r = props.reveal
  hitId.value = r?.toolUseId || ''
  if (!r?.toolUseId) return
  const c = props.calls.find((x) => x.tool_use_id === r.toolUseId)
  if (!c) return
  open.value = true
  if (expandable(c) && r.field !== 'tool_name' && !shown[c.tool_use_id]) toggle(c)
  nextTick(() => document.getElementById(`pf-row-${c.tool_use_id}`)?.scrollIntoView?.({ block: 'center' }))
}, { immediate: true })
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-sum { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; width: 100%; min-height: 36px; padding: 6px 10px; text-align: left; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); cursor: pointer; }
.pf-chips { color: var(--pf-muted); font-size: 12.5px; overflow-wrap: anywhere; }
.pf-ar { order: 2; margin-left: auto; }
.pf-toollist { list-style: none; margin: 6px 0 0; padding: 0; border: 1px solid var(--pf-line); border-radius: 6px; overflow: hidden; max-height: 480px; overflow-y: auto; }
.pf-toollist li { display: block; padding: 0; border-top: 1px solid var(--pf-line); font-size: 12.5px; background: var(--pf-card); }
.pf-toollist li:first-child { border-top: 0; }
.pf-toollist li.pf-hit { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
.pf-toollist li > .td { margin: 0 10px 8px; }
.pf-row { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; min-height: 30px; padding: 5px 10px; border: 0; background: transparent; color: var(--pf-text); font: inherit; text-align: left; }
button.pf-row { cursor: pointer; }
button.pf-row:hover { background: var(--pf-accent-soft); }
.pf-row .pf-ar { order: 0; margin: 0; flex: none; width: 1em; color: var(--pf-muted); }
.pf-row b { flex: none; min-width: 54px; }
.pf-row code { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pf-muted); }
.pf-chip { flex: none; padding: 0 7px; border: 1px solid var(--pf-accent); border-radius: 9px; font-size: 11.5px; color: var(--pf-accent); }
.pf-st { flex: none; color: var(--pf-muted); }
.pf-st.pf-bad { color: var(--pf-text); font-weight: 700; }
.pf-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
.pf-static { padding-left: 29px; }
.pf-more { padding: 5px 10px; color: var(--pf-muted); }
:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer */
@media (pointer: coarse) {
  .pf-sum, .pf-row { min-height: 44px; }
}
</style>
