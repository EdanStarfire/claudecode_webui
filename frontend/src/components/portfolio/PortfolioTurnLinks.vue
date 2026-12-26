<template>
  <section aria-labelledby="pf-lnk-h" data-testid="turn-links">
    <h4 id="pf-lnk-h">Links registered · {{ shown.length }}</h4>
    <ul class="pf-list">
      <li v-for="l in shown" :key="l.label">
        <PortfolioLinkRow :link="l" :read-only="readOnly" @delete="remove" />
      </li>
    </ul>
    <p v-if="error" class="pf-err" role="alert">{{ error }}</p>
  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import PortfolioLinkRow from './PortfolioLinkRow.vue'
import { usePortfolioTrayStore, trayKey } from '@/stores/portfolioTray'

// Issue #2460 / #2593: links the agent registered during the turn, one shared row each. Once the session's list is loaded a
// link deleted since the (cached) turn was read disappears from here, and the URL shown is the current one.
const props = defineProps({ links: { type: Array, required: true }, sessionId: { type: String, default: "" }, readOnly: { type: Boolean, default: false } })
const tray = usePortfolioTrayStore()
const error = ref('')
const mountedAt = Date.now() // a list kept from an earlier visit may predate a registration: only a fresh one filters
watch(() => props.sessionId, (id) => { if (id) tray.load(id, null, { reuse: true }) }, { immediate: true })
const entry = computed(() => (props.sessionId ? tray.entryOf(trayKey(props.sessionId)) : null))
const shown = computed(() => {
  if (entry.value?.status !== 'ready' || entry.value.loadedAt < mountedAt) return props.links
  const current = new Map(entry.value.links.map((l) => [l.label, l]))
  return props.links.filter((l) => current.has(l.label)).map((l) => current.get(l.label))
})
async function remove(l) {
  error.value = ''
  try { await tray.removeLink(props.sessionId, l.label) } catch { error.value = `Could not delete ${l.label}.` }
}
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.pf-err { margin: 6px 0 0; color: var(--pf-st-error); font-size: 12px; }
</style>
