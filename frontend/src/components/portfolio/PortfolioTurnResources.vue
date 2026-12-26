<template>
  <section aria-labelledby="pf-res-h" data-testid="turn-resources">
    <h4 id="pf-res-h">Resources registered · {{ shown.length }}</h4>
    <ul class="pf-list">
      <li v-for="r in shown" :key="r.resource_id" data-testid="turn-resource">
        <PortfolioResourceRow :resource="r" :group="groupOf(r)" :session-id="sessionId" show-add @add="(x) => $emit('add', x)" />
      </li>
    </ul>
  </section>
</template>

<script setup>
import { computed, watch } from 'vue'
import PortfolioResourceRow from './PortfolioResourceRow.vue'
import { usePortfolioTrayStore, trayKey } from '@/stores/portfolioTray'
import { findGroupFor } from '@/utils/portfolioTray'

// Issue #2460 / #2593: the resources registered in the turn, one shared row each (no inline preview: Expand opens the viewer).
// The session's tray list gives each row its version history and hides a version deleted since the (cached) turn was read.
const props = defineProps({ resources: { type: Array, required: true }, sessionId: { type: String, required: true } })
defineEmits(['add'])
const tray = usePortfolioTrayStore()
// always reload on mount / session change: a list kept from an earlier visit may predate a registration and must not hide it
const mountedAt = Date.now()
watch(() => props.sessionId, (id) => { if (id) tray.load(id, null, { reuse: true }) }, { immediate: true })
const entry = computed(() => tray.entryOf(trayKey(props.sessionId)))
const ready = computed(() => entry.value?.status === 'ready' && entry.value.loadedAt >= mountedAt)
const groupOf = (r) => (ready.value ? findGroupFor(entry.value.groups, r.resource_id) : null)
// a list cut at its limit (hasMore) cannot prove a version is gone
const shown = computed(() => (ready.value && !entry.value.hasMore ? props.resources.filter((r) => groupOf(r)) : props.resources))
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
</style>
