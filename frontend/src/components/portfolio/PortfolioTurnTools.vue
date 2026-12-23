<template>
  <section aria-labelledby="pf-tools-h" data-testid="turn-tools">
    <h4 id="pf-tools-h">Tool calls · {{ total }}</h4>
    <button type="button" class="pf-sum" :aria-expanded="open ? 'true' : 'false'" aria-controls="pf-toollist" data-testid="turn-tools-toggle" @click="open = !open">
      <span class="pf-ar" aria-hidden="true">{{ open ? '▾' : '▸' }}</span>
      <b>{{ open ? 'Hide' : 'Show' }} {{ total }} tool calls</b>
      <span class="pf-chips">{{ breakdown }}</span>
    </button>
    <ul v-if="open" id="pf-toollist" class="pf-toollist" data-no-step>
      <li v-for="(c, i) in calls" :key="c.tool_use_id || i"><b>{{ c.name }}</b><code :title="c.summary">{{ c.summary }}</code></li>
      <li v-if="more > 0" class="pf-more">{{ more }} more not shown</li>
    </ul>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'
import { toolBreakdown } from '@/utils/portfolioTurns'

// Issue #2460: collapsed tool call list (call order, name + one-line summary).
const props = defineProps({ calls: { type: Array, required: true }, totalCount: { type: Number, default: null }, truncated: { type: Boolean, default: false } })
const open = ref(false)
const total = computed(() => (Number.isFinite(props.totalCount) ? props.totalCount : props.calls.length))
const more = computed(() => (props.truncated ? Math.max(0, total.value - props.calls.length) : 0))
const breakdown = computed(() => toolBreakdown(props.calls))
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-sum { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; width: 100%; min-height: 36px; padding: 6px 10px; text-align: left; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); cursor: pointer; }
.pf-chips { color: var(--pf-muted); font-size: 12.5px; overflow-wrap: anywhere; }
.pf-ar { order: 2; margin-left: auto; }
.pf-toollist { list-style: none; margin: 6px 0 0; padding: 0; border: 1px solid var(--pf-line); border-radius: 6px; overflow: hidden; max-height: 320px; overflow-y: auto; }
.pf-toollist li { display: flex; gap: 10px; padding: 5px 10px; border-top: 1px solid var(--pf-line); font-size: 12.5px; background: var(--pf-card); }
.pf-toollist li:first-child { border-top: 0; }
.pf-toollist b { flex: none; min-width: 54px; }
.pf-toollist code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pf-muted); }
.pf-more { color: var(--pf-muted); }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-sum { min-height: 44px; }
}
</style>
