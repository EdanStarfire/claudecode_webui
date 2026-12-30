<template>
  <div data-testid="fh-all">
    <section class="fh-section fh-filters" aria-label="Search and filters">
      <div class="fh-search">
        <label class="fh-flabel" for="fh-q">Search</label>
        <input id="fh-q" v-model="q" type="search" class="fh-input fh-q" autocomplete="off" spellcheck="false" :placeholder="`Search by ${FIELDS[field].toLowerCase()}`" data-testid="fh-search">
        <label class="fh-flabel fh-sr" for="fh-field">Search in</label>
        <select id="fh-field" v-model="field" class="fh-input" data-testid="fh-search-field">
          <option v-for="(label, key) in FIELDS" :key="key" :value="key">{{ label }}</option>
        </select>
      </div>
      <fieldset class="fh-fs">
        <legend class="fh-flabel">Status</legend>
        <label v-for="s in STATUSES" :key="s" class="fh-check"><input v-model="status" type="checkbox" :value="s" :data-testid="`fh-status-${s}`"> {{ STATUS_LABELS[s] }}</label>
      </fieldset>
      <fieldset class="fh-fs">
        <legend class="fh-flabel">Who acts next</legend>
        <label v-for="d in DIRECTIONS" :key="d.value" class="fh-check"><input v-model="direction" type="radio" name="fh-direction" :value="d.value" :data-testid="`fh-direction-${d.value || 'any'}`"> {{ d.label }}</label>
      </fieldset>
    </section>

    <p class="fh-note" role="status" aria-live="polite" data-testid="fh-count">{{ countText }}</p>
    <p v-if="store.listStatus === 'loading'" class="fh-note" data-testid="fh-loading">Loading…</p>
    <div v-else-if="store.listStatus === 'error'" class="fh-banner" data-testid="fh-error">Could not load the follow-ups. <button type="button" class="fh-link" @click="load">Retry</button></div>
    <p v-else-if="!store.rows.length && store.listStatus === 'ready'" class="fh-note" data-testid="fh-empty">No follow-up had an action in this period{{ filtered ? ' that matches the filters' : '' }}.</p>

    <ul class="fh-list fh-rows" data-testid="fh-rows">
      <li v-for="r in store.rows" :key="r.followup_id" class="fh-arow" :data-status="r.status" data-testid="fh-row">
        <div class="fh-arow-head">
          <button type="button" class="fh-caret" :aria-expanded="open.has(r.followup_id) ? 'true' : 'false'" :aria-controls="`fh-actions-${r.followup_id}`" :aria-label="`Actions of ${r.what}`" data-testid="fh-toggle" @click="toggle(r)">{{ open.has(r.followup_id) ? '▾' : '▸' }}</button>
          <div class="fh-arow-main">
            <span class="fh-arow-top"><span class="fh-chip" data-testid="fh-status">{{ STATUS_LABELS[r.status] || r.status }}</span><FhTitle :row="r" :period="store.period" /></span>
            <span class="fh-meta">
              <span data-testid="fh-who">{{ whoNext(r) }}</span>
              <span data-testid="fh-session">{{ sessionLabel(r) }}<span v-if="r.session_deleted" class="fh-tag">session deleted</span></span>
              <span>{{ projectLabel(r) }}</span>
              <span>Last action {{ dayTime(r.last_action_at) }}</span>
              <span data-testid="fh-count-actions">{{ plural(r.action_count, 'action') }} in this period</span>
            </span>
          </div>
        </div>
        <div v-if="open.has(r.followup_id)" :id="`fh-actions-${r.followup_id}`" class="fh-actions" data-testid="fh-actions">
          <p v-if="entryOf(r).status === 'loading'" class="fh-note">Loading actions…</p>
          <p v-else-if="entryOf(r).status === 'error'" class="fh-note">Could not load the actions. <button type="button" class="fh-link" @click="store.loadHistory(r)">Retry</button></p>
          <template v-else-if="entryOf(r).status === 'ready'">
            <ol class="fh-list" :aria-label="`Actions on ${r.what}`">
              <li v-for="a in shown(r)" :key="a.key" class="fh-action" data-testid="fh-action">
                <span class="fh-action-line"><b>{{ a.verb }}</b> by {{ a.who.toLowerCase() }} <span class="fh-muted">{{ dayTime(a.at / 1000) }}</span></span>
                <span v-if="a.text" class="fh-action-text">{{ a.text }}</span>
              </li>
            </ol>
            <button v-if="split(r).earlier.length && !earlier.has(r.followup_id)" type="button" class="fh-btn" data-testid="fh-earlier" @click="showEarlier(r)">Show {{ split(r).earlier.length }} earlier</button>
          </template>
        </div>
      </li>
    </ul>
    <p v-if="store.total > store.rows.length && store.listStatus === 'ready'" class="fh-note" data-testid="fh-more-note">
      Showing {{ store.rows.length }} of {{ store.total }}; the loaded ones are ordered by latest action.
      <button type="button" class="fh-btn" :disabled="store.moreLoading" data-testid="fh-more" @click="store.loadMore()">Load more</button>
    </p>
  </div>
</template>

<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { useFollowupHistoryStore } from '@/stores/followupHistory'
import { STATUSES, dayTime, plural, projectLabel, sessionLabel, splitActions, whoNext } from '@/utils/followupHistory'
import { STATUS_LABELS } from '@/utils/portfolioFollowups'
import FhTitle from './FhTitle.vue'

// Issue #2675: the All view. One request per filter change (`/api/followups/actions`, up to 200 rows, newest action first); the history of a
// row is read only when it is expanded and shows the actions of the period, the rest behind "Show N earlier". The text is plain.
const props = defineProps({ days: { type: Number, required: true } })
const store = useFollowupHistoryStore()
const FIELDS = { q: 'Text', person: 'Person', session: 'Session', project: 'Project' }
const DIRECTIONS = [{ value: '', label: 'Anyone' }, { value: 'you', label: 'You' }, { value: 'others', label: 'Others' }]
const q = ref('')
const field = ref('q')
const status = ref([...STATUSES])
const direction = ref('')
const open = ref(new Set())
const earlier = ref(new Set())
const filtered = computed(() => !!q.value.trim() || status.value.length < STATUSES.length || !!direction.value)
const filters = computed(() => ({ q: q.value, field: field.value, status: STATUSES.filter((s) => status.value.includes(s)), direction: direction.value }))
const load = () => { open.value = new Set(); earlier.value = new Set(); return store.load('all', props.days, filters.value) }
let timer = null
watch([q, field], () => { clearTimeout(timer); timer = setTimeout(load, 300) })
watch([status, direction], load)
watch(() => props.days, load, { immediate: true })
onBeforeUnmount(() => clearTimeout(timer))

const countText = computed(() => (store.listStatus === 'ready' ? `${plural(store.total, 'follow-up')}${filtered.value ? ' match' : ''} with an action in this period` : ''))
const entryOf = (r) => store.histories.get(r.followup_id) || { status: 'loading', history: [] }
const split = (r) => splitActions(r, entryOf(r).history, store.period?.start_ts ?? 0, store.period?.end_ts ?? Infinity)
const shown = (r) => (earlier.value.has(r.followup_id) ? [...split(r).earlier, ...split(r).period] : split(r).period)
function toggle(r) {
  const next = new Set(open.value)
  if (next.delete(r.followup_id)) { open.value = next; return }
  next.add(r.followup_id)
  open.value = next
  store.loadHistory(r)
}
function showEarlier(r) { earlier.value = new Set(earlier.value).add(r.followup_id) }
</script>

<style scoped>
.fh-filters { display: flex; flex-wrap: wrap; gap: 8px 20px; align-items: flex-start; }
.fh-search { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; flex: 1 1 320px; min-width: 0; }
.fh-q { flex: 1 1 160px; }
.fh-flabel { font-size: 12px; color: var(--pf-muted); margin: 0; padding: 0; }
.fh-fs { border: 0; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 2px 12px; align-items: center; min-width: 0; }
.fh-check { display: inline-flex; align-items: center; gap: 4px; font-size: 13px; min-height: 28px; }
.fh-check input { width: 16px; height: 16px; }
.fh-arow { padding: 8px 0; border-top: 1px solid var(--pf-line); }
.fh-arow:first-child { border-top: 0; }
.fh-rows { background: var(--pf-card); border: 1px solid var(--pf-line); border-radius: 8px; padding: 4px 12px; }
.fh-rows:empty { display: none; }
.fh-arow-head { display: flex; gap: 6px; align-items: flex-start; min-width: 0; }
.fh-caret { flex: none; width: 28px; min-height: 28px; border: 0; background: transparent; color: var(--pf-text); cursor: pointer; font-size: 14px; }
.fh-caret:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: 1px; }
.fh-arow-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 13px; }
.fh-arow-top { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; }
.fh-chip { flex: none; padding: 0 6px; border: 1px solid var(--pf-line); border-radius: 10px; font-size: 11px; color: var(--pf-muted); }
.fh-arow[data-status='done'] .fh-chip { border-style: solid; color: var(--pf-st-idle); }
.fh-arow[data-status='ignored'] .fh-chip { border-style: dashed; }
.fh-meta { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: 12px; color: var(--pf-muted); }
.fh-actions { margin: 6px 0 0 34px; }
.fh-action { display: flex; flex-direction: column; gap: 1px; padding: 4px 0; font-size: 12px; border-top: 1px dashed var(--pf-line); }
.fh-action:first-child { border-top: 0; }
.fh-action-text { overflow-wrap: anywhere; white-space: pre-wrap; color: var(--pf-text); }
@media (pointer: coarse) {
  .fh-caret { width: 44px; min-height: 44px; }
  .fh-check { min-height: 44px; }
  .fh-check input { width: 22px; height: 22px; }
}
@media (max-width: 480px) { .fh-actions { margin-left: 8px; } .fh-rows { padding: 4px 8px; } }
</style>
