<template>
  <section aria-labelledby="pf-res-h" data-testid="turn-resources">
    <h4 id="pf-res-h">Resources registered · {{ resources.length }}</h4>
    <ul class="pf-list">
      <li v-for="r in resources" :key="r.resource_id" class="pf-res" data-testid="turn-resource">
        <div class="pf-top">
          <span class="pf-chip">{{ kind(r).label }}</span>
          <span class="pf-title">{{ r.title || r.original_name }}</span>
          <span class="pf-chip" :class="{ 'pf-new': r.marker === 'new' }">{{ r.marker }}</span>
          <span class="pf-file">{{ r.original_name }}</span>
          <span class="pf-btns">
            <button v-if="kind(r).preview" type="button" class="pf-btn" :aria-expanded="isOpen(r) ? 'true' : 'false'" :aria-controls="`pf-pv-${r.resource_id}`" data-testid="turn-res-preview" @click="toggle(r)">{{ isOpen(r) ? 'Hide preview' : 'Preview' }}</button>
            <button v-if="kind(r).preview" type="button" class="pf-btn" :aria-label="`Expand ${r.title || r.original_name} (full view)`" data-testid="turn-res-expand" @click="expand(r, $event)">Expand</button>
            <a class="pf-btn" :href="downloadUrl(r)" download :aria-label="`Download ${r.original_name || r.title}`" data-testid="turn-res-download">Download</a>
            <button type="button" class="pf-btn" :aria-label="`Add ${r.original_name || r.title} to chat`" data-testid="turn-res-add" @click="$emit('add', r)">Add to chat</button>
          </span>
        </div>
        <div v-if="isOpen(r)" :id="`pf-pv-${r.resource_id}`" class="pf-pv" data-no-step>
          <p v-if="state(r).loading" class="pf-note" role="status">Loading preview…</p>
          <p v-else-if="state(r).error" class="pf-note" role="alert">Could not load the preview.</p>
          <img v-else-if="kind(r).preview === 'image'" :src="viewUrl(r)" :alt="r.title || r.original_name" loading="lazy">
          <div v-else-if="kind(r).preview === 'markdown' && state(r).text != null" class="pf-mdpv"><MarkdownView :content="state(r).text" /></div>
          <div v-else-if="kind(r).preview === 'csv' && state(r).text != null" class="pf-tbl" tabindex="0" role="region" aria-label="CSV preview">
            <table><thead><tr><th v-for="(c, i) in csv(r)[0] || []" :key="i" scope="col">{{ c }}</th></tr></thead>
              <tbody><tr v-for="(row, ri) in csv(r).slice(1)" :key="ri"><td v-for="(c, ci) in row" :key="ci">{{ c }}</td></tr></tbody></table>
          </div>
          <pre v-else-if="state(r).text != null" tabindex="0"><code>{{ state(r).text }}</code></pre>
        </div>
      </li>
    </ul>
  </section>
</template>

<script setup>
import { nextTick, onBeforeUnmount, reactive, watch } from 'vue'
import MarkdownView from '@/components/common/MarkdownView.vue'
import { useResourceStore } from '@/stores/resource'
import { parseCsv, resourceKind } from '@/utils/portfolioTurns'

// Issue #2460: registered resources of the turn, in registration order. Previews reuse the resource store's URLs
// (same token handling as the gallery) and fetchTextContent; Download is a plain link; Add to chat is emitted.
const props = defineProps({ resources: { type: Array, required: true }, sessionId: { type: String, required: true } })
defineEmits(['add'])
const resourceStore = useResourceStore()
const open = reactive({})
const texts = reactive({})
const kind = resourceKind
const isOpen = (r) => !!open[r.resource_id]
const state = (r) => texts[r.resource_id] || {}
const csv = (r) => parseCsv(state(r).text)
const viewUrl = (r) => resourceStore.getResourceUrl(props.sessionId, r.resource_id)
const downloadUrl = (r) => resourceStore.getDownloadUrl(props.sessionId, r.resource_id)

// Issue #2486: Expand opens the app's existing full-view resource viewer (ResourceFullView, mounted app-wide
// and teleported to body) pinned to exactly this turn resource, so the version shown here (new / vN) is the
// one expanded. Focus returns to the Expand button when the viewer closes (Esc layer: usePortfolioTurnPanel).
let expandOpener = null
function expand(r, e) {
  expandOpener = e?.currentTarget || null
  resourceStore.openFullViewForResource(props.sessionId, r)
}
watch(() => resourceStore.fullViewOpen, (isOpen) => {
  if (isOpen || !expandOpener) return
  const el = expandOpener
  expandOpener = null
  nextTick(() => { if (el.isConnected) el.focus({ preventScroll: true }) })
})
onBeforeUnmount(() => { if (expandOpener && resourceStore.fullViewOpen) resourceStore.closeFullView() })

async function toggle(r) {
  const id = r.resource_id
  open[id] = !open[id]
  if (!open[id] || kind(r).preview === 'image' || texts[id]?.text != null) return
  texts[id] = { loading: true }
  const text = await resourceStore.fetchTextContent(props.sessionId, id)
  texts[id] = text == null ? { error: true } : { text }
}
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.pf-res { border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); }
.pf-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 8px 10px; }
.pf-chip { display: inline-block; padding: 0 7px; border: 1px solid var(--pf-line); border-radius: 9px; font-size: 11.5px; background: var(--pf-panel); white-space: nowrap; }
.pf-chip.pf-new { border-color: var(--pf-accent); font-weight: 700; }
.pf-title { font-weight: 700; min-width: 0; overflow-wrap: anywhere; }
.pf-file { color: var(--pf-muted); font-size: 12px; font-family: ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.pf-btns { margin-left: auto; display: flex; flex-wrap: wrap; gap: 6px; }
.pf-btn { display: inline-flex; align-items: center; min-height: 32px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; text-decoration: none; cursor: pointer; }
.pf-btn:hover { background: var(--pf-accent-soft); }
.pf-pv { border-top: 1px solid var(--pf-line); padding: 10px; max-height: 280px; overflow: auto; background: var(--pf-bg); }
.pf-pv img { display: block; max-width: 100%; height: auto; border: 1px solid var(--pf-line); border-radius: 4px; }
.pf-pv pre { margin: 0; font-size: 12.5px; white-space: pre; color: var(--pf-text); }
.pf-tbl { overflow: auto; max-width: 100%; }
.pf-tbl table { border-collapse: collapse; font-size: 13px; min-width: 100%; }
.pf-tbl th, .pf-tbl td { border: 1px solid var(--pf-line); padding: 4px 8px; text-align: left; vertical-align: top; }
.pf-tbl th { background: var(--pf-panel); }
.pf-note { margin: 0; color: var(--pf-muted); }
.pf-mdpv { overflow-wrap: anywhere; }
@media (max-width: 599.98px) {
  .pf-btns { margin-left: 0; width: 100%; }
  .pf-btns .pf-btn { flex: 1 1 0; justify-content: center; }
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-btn { min-height: 44px; }
}
</style>
