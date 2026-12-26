<template>
  <div :id="dialogId" class="pf-trd" role="dialog" :aria-label="`${title}, ${total} ${total === 1 ? 'item' : 'items'}`" data-no-step data-testid="tray-dropdown">
    <div class="pf-trd-head">
      <input
        ref="filterEl" v-model="query" type="search" class="pf-trd-filter" data-testid="tray-filter" autocomplete="off" spellcheck="false"
        :aria-label="kind === 'links' ? 'Filter links by label or URL' : 'Filter resources by title or file name'"
        :placeholder="kind === 'links' ? 'Filter links' : 'Filter resources'"
      >
      <button type="button" class="pf-trd-close" data-testid="tray-close" :aria-label="`Close ${title.toLowerCase()}`" title="Close (Esc)" @click="$emit('close')">×</button>
    </div>
    <p class="pf-sr" role="status" aria-live="polite" data-testid="tray-count-live">{{ liveText }}</p>
    <p class="pf-trd-count" aria-hidden="true">{{ countText }}</p>
    <p v-if="status === 'loading'" class="pf-trd-note" role="status">Loading…</p>
    <p v-else-if="status === 'error'" class="pf-trd-note" role="alert">Could not load {{ title.toLowerCase() }}. <button type="button" class="pf-trd-retry" @click="$emit('retry')">Retry</button></p>
    <p v-else-if="!shownCount" class="pf-trd-note" data-testid="tray-empty">{{ query.trim() ? `Nothing matches “${query.trim()}”.` : `No ${title.toLowerCase()}.` }}</p>
    <ul v-if="kind === 'resources'" class="pf-trd-list">
      <li v-for="g in shownResources" :key="g.resource_id" class="pf-trd-item">
        <PortfolioResourceRow
          :resource="g" :group="g" :session-id="sessionId" :archive="archive" :this-turn="isThisTurn(g, turnResourceIds)"
          :read-only="readOnly" :show-add="!readOnly" @add="(r) => $emit('add', r)"
        />
      </li>
    </ul>
    <ul v-else class="pf-trd-list">
      <li v-for="l in shownLinks" :key="l.label" class="pf-trd-item">
        <PortfolioLinkRow :link="l" :read-only="readOnly" @delete="removeLink" />
      </li>
    </ul>
    <p v-if="error" class="pf-trd-note pf-trd-err" role="alert">{{ error }}</p>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PortfolioResourceRow from './PortfolioResourceRow.vue'
import PortfolioLinkRow from './PortfolioLinkRow.vue'
import { usePortfolioTrayStore } from '@/stores/portfolioTray'
import { filterByKey, isThisTurn } from '@/utils/portfolioTray'

// Issue #2593: the tray dropdown (non-modal dialog, absolutely positioned inside the panel body wrapper by the panel). The filter
// narrows per keystroke over the loaded list (client-side, keys built once at load); the input sits outside the re-rendered list, so
// typing keeps focus. A list longer than the loaded page (hasMore) also asks the server (debounced). The result count is announced
// politely, debounced, never per keystroke.
const props = defineProps({
  kind: { type: String, required: true }, // 'resources' | 'links'
  entryKey: { type: String, required: true },
  sessionId: { type: String, required: true },
  archive: { type: Object, default: null },
  turnResourceIds: { type: Object, default: null },
  focusToken: { type: Number, default: 0 },
  dialogId: { type: String, default: 'pf-tray-dialog' },
})
defineEmits(['close', 'add', 'retry'])
const tray = usePortfolioTrayStore()
const query = ref('')
const filterEl = ref(null)
const error = ref('')
const entry = computed(() => tray.entryOf(props.entryKey))
const status = computed(() => entry.value?.status || 'loading')
const readOnly = computed(() => !!props.archive)
const title = computed(() => (props.kind === 'links' ? 'Links' : 'Resources'))

const baseResources = computed(() => entry.value?.groups || [])
const serverSearch = computed(() => {
  const s = entry.value?.search
  return s && s.query === query.value.trim() ? s : null
})
const shownResources = computed(() => {
  if (serverSearch.value) return serverSearch.value.groups
  const keys = entry.value?.resourceKeys
  return filterByKey(baseResources.value, (g) => keys?.get(g.resource_id) || '', query.value)
})
const shownLinks = computed(() => {
  const keys = entry.value?.linkKeys
  return filterByKey(entry.value?.links || [], (l) => keys?.get(l.label) || '', query.value)
})
const shownCount = computed(() => (props.kind === 'links' ? shownLinks.value.length : shownResources.value.length))
const total = computed(() => (props.kind === 'links' ? entry.value?.links.length || 0 : entry.value?.hasMore ? entry.value.total : baseResources.value.length))
const noun = computed(() => (props.kind === 'links' ? 'links' : 'resources'))
const countText = computed(() => (query.value.trim() ? `${shownCount.value} of ${total.value} ${noun.value}` : `${total.value} ${noun.value}`))

// polite announcement of the result count, debounced (300 ms)
const liveText = ref('')
let liveTimer = null
watch([shownCount, query], () => {
  clearTimeout(liveTimer)
  liveTimer = setTimeout(() => { liveText.value = query.value.trim() ? countText.value : '' }, 300)
})
// beyond the loaded page the server searches too (250 ms debounce)
let searchTimer = null
watch(query, (q) => {
  clearTimeout(searchTimer)
  if (props.kind !== 'resources' || !entry.value?.hasMore) return
  searchTimer = setTimeout(() => { tray.searchRemote(props.entryKey, q).catch(() => {}) }, 250)
})
onBeforeUnmount(() => { clearTimeout(liveTimer); clearTimeout(searchTimer); if (entry.value?.search) tray.searchRemote(props.entryKey, '').catch(() => {}) })

async function removeLink(l) {
  error.value = ''
  try { await tray.removeLink(props.sessionId, l.label) } catch { error.value = `Could not delete ${l.label}.` }
}
const focusFilter = () => nextTick(() => filterEl.value?.focus({ preventScroll: true }))
onMounted(focusFilter)
watch(() => props.focusToken, focusFilter)
watch(() => props.kind, () => { query.value = ''; focusFilter() })
</script>

<style scoped>
.pf-trd { position: absolute; z-index: 5; top: 0; left: 0; width: min(480px, 100%); max-height: 100%; overflow: auto; overscroll-behavior: contain; box-sizing: border-box; padding: 8px 10px 10px; border: 1px solid var(--pf-line); border-top: 0; border-radius: 0 0 8px 8px; background: var(--pf-bg); color: var(--pf-text); box-shadow: 0 8px 20px color-mix(in srgb, var(--pf-text) 22%, transparent); }
@media (prefers-reduced-motion: no-preference) { .pf-trd { animation: pf-trd-in 120ms ease-out; } }
@keyframes pf-trd-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
.pf-trd-head { display: flex; gap: 6px; align-items: center; }
.pf-trd-filter { flex: 1; min-width: 0; min-height: 34px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 16px; }
.pf-trd-filter:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-trd-close { width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); border: 1px solid var(--pf-line); border-radius: var(--hdr-btn-radius, 6px); background: var(--pf-card); color: var(--pf-text); font-size: 15px; line-height: 1; cursor: pointer; }
.pf-trd-count { margin: 6px 0 4px; font-size: 12px; color: var(--pf-muted); }
.pf-trd-note { margin: 8px 0; font-size: 13px; color: var(--pf-muted); }
.pf-trd-err { color: var(--pf-st-error); }
.pf-trd-retry { border: 0; background: none; color: var(--pf-accent); text-decoration: underline; cursor: pointer; padding: 0; }
.pf-trd-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.pf-trd-item { content-visibility: auto; contain-intrinsic-size: auto 84px; }
.pf-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (max-width: 599.98px) { .pf-trd { width: 100%; border-radius: 0; border-left: 0; border-right: 0; } }
@media (pointer: coarse) { .pf-trd-filter { min-height: 44px; } .pf-trd-close { position: relative; } .pf-trd-close::before { content: ''; position: absolute; left: 50%; top: 50%; width: 44px; height: 44px; transform: translate(-50%, -50%); } }
</style>
