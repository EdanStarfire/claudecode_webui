<template>
  <div class="fh-view" v-bind="hostRootAttrs" data-testid="followup-history-view">
    <div class="fh-scroll">
      <div class="fh-page">
        <div class="fh-top">
          <h1 class="fh-title">Follow-ups</h1>
          <div class="fh-controls">
            <div class="fh-seg" role="group" aria-label="View">
              <button v-for="v in VIEW_OPTIONS" :key="v.value" type="button" class="fh-seg-btn" :class="{ 'fh-on': view === v.value }" :aria-pressed="view === v.value ? 'true' : 'false'" :data-testid="`fh-view-${v.value}`" @click="setQuery({ view: v.value })">{{ v.label }}</button>
            </div>
            <div class="fh-seg" role="group" aria-label="Period">
              <button v-for="p in PERIODS" :key="p" type="button" class="fh-seg-btn" :class="{ 'fh-on': days === p }" :aria-pressed="days === p ? 'true' : 'false'" :aria-label="`Last ${p} days`" :data-testid="`fh-period-${p}`" @click="setQuery({ days: p })">{{ p }} days</button>
            </div>
          </div>
        </div>
        <FhReport v-if="view === 'report'" :days="days" />
        <FhAll v-else :days="days" />
      </div>
    </div>
    <TurnPanelLayer />
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, provide } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { provideTurnPanelHost } from '@/composables/useTurnPanelHost'
import { useSessionStore } from '@/stores/session'
import { useFollowupHistoryStore } from '@/stores/followupHistory'
import { PERIODS, parsePeriod, parseView } from '@/utils/followupHistory'
import TurnPanelLayer from '../portfolio/TurnPanelLayer.vue'
import FhReport from './FhReport.vue'
import FhAll from './FhAll.vue'

// Issue #2675: the Follow-ups page. `?view=report|all&days=7|14|30` is the whole page state that survives a reload or a shared link
// (the turn panel adds its own `panel` / `turn` / `run` params next to them). The panel is hosted here like on At a Glance.
const route = useRoute()
const router = useRouter()
const store = useFollowupHistoryStore()
const sessionStore = useSessionStore()
const host = provideTurnPanelHost({ routeName: 'followups' })
const { hostRootAttrs } = host
const VIEW_OPTIONS = [{ value: 'report', label: 'Report' }, { value: 'all', label: 'All' }]
const view = computed(() => parseView(route.query.view))
const days = computed(() => parsePeriod(route.query.days))

function setQuery(change) {
  const query = { ...route.query }
  if (change.view) { if (change.view === 'report') delete query.view; else query.view = change.view }
  if (change.days) { if (change.days === 7) delete query.days; else query.days = String(change.days) }
  for (const k of ['panel', 'turn', 'run']) delete query[k]
  router.replace({ path: route.path, query })
}

/** Open the session of a follow-up at the latest turn with an action in the period, tray open at that follow-up. No session = no link. */
const canOpen = (row) => !row.session_deleted && !!sessionStore.getSession(row.session_id)
function openFollowup(row, period, opener) {
  if (!canOpen(row)) return
  host.ctl.open(row.session_id, { opener, tray: 'followups', followup: { id: row.followup_id, startTs: period?.start_ts, endTs: period?.end_ts } })
}
function openSession(row, opener) {
  if (canOpen(row)) host.ctl.open(row.session_id, { opener })
}
provide('fhActions', { canOpen, openFollowup, openSession })

onMounted(() => { store.watching = true })
onBeforeUnmount(() => { store.watching = false })
</script>

<style>
.fh-view { height: 100%; min-height: 0; display: flex; flex-direction: column; overflow: hidden; background: var(--pf-bg); color: var(--pf-text); }
.fh-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.fh-page { max-width: 1200px; margin: 0 auto; padding: 12px 16px 48px; min-width: 0; }
.fh-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin-bottom: 12px; }
.fh-title { font-size: 18px; font-weight: 600; margin: 0; }
.fh-controls { display: flex; flex-wrap: wrap; gap: 8px; }
.fh-seg { display: inline-flex; border: 1px solid var(--pf-line); border-radius: 6px; overflow: hidden; }
.fh-seg-btn { min-height: 30px; padding: 0 12px; border: 0; border-left: 1px solid var(--pf-line); background: transparent; color: var(--pf-text); font-size: 13px; cursor: pointer; }
.fh-seg-btn:first-child { border-left: 0; }
.fh-seg-btn.fh-on { background: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 600; }
.fh-seg-btn:focus-visible, .fh-btn:focus-visible, .fh-link:focus-visible, .fh-input:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: 1px; }

.fh-section { background: var(--pf-card); border: 1px solid var(--pf-line); border-radius: 8px; padding: 12px; margin-bottom: 16px; min-width: 0; }
.fh-h2 { font-size: 15px; font-weight: 600; margin: 0; }
.fh-h2-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
.fh-note { margin: 4px 0 8px; font-size: 12px; color: var(--pf-muted); overflow-wrap: anywhere; }
.fh-muted { color: var(--pf-muted); }
.fh-banner { padding: 8px 12px; margin-bottom: 12px; border: 1px solid var(--pf-line); border-left: 4px solid var(--pf-st-paused); border-radius: 6px; background: var(--pf-card); font-size: 13px; }
.fh-btn { min-height: 28px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 4px; background: transparent; color: var(--pf-text); font-size: 12px; cursor: pointer; }
.fh-btn:disabled { opacity: 0.6; cursor: default; }
.fh-link { background: none; border: 0; padding: 0; color: var(--pf-accent); text-align: left; font: inherit; cursor: pointer; text-decoration: underline; overflow-wrap: anywhere; }
.fh-input { min-height: 30px; padding: 0 8px; border: 1px solid var(--pf-line); border-radius: 4px; background: var(--pf-bg); color: var(--pf-text); font-size: 13px; min-width: 0; }
.fh-tag { display: inline-block; padding: 0 5px; margin-left: 6px; border: 1px solid var(--pf-line); border-radius: 4px; font-size: 10px; line-height: 1.5; color: var(--pf-muted); white-space: nowrap; vertical-align: middle; }
.fh-list { list-style: none; margin: 0; padding: 0; }
.fh-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

@media (max-width: 480px) {
  .fh-page { padding: 8px 8px 48px; }
  .fh-controls, .fh-seg { width: 100%; }
  .fh-seg-btn { flex: 1 1 0; }
}
@media (pointer: coarse) {
  .fh-seg-btn { min-height: 44px; }
  .fh-btn, .fh-input { min-height: 44px; min-width: 44px; padding-left: 12px; padding-right: 12px; }
  .fh-link { min-height: 44px; display: inline-flex; align-items: center; }
}
</style>
