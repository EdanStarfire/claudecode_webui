<template>
  <AagSection
    kind="schedule-health"
    title="Schedule health"
    :description="description"
    :empty-text="emptyText"
    :count="store.problems.length"
    :status="sectionStatus"
    loading-text="Loading schedules…"
    failed-text="Schedules could not be loaded, so this list may be incomplete."
    @retry="store.load()"
  >
    <li
      v-for="p in store.problems"
      :key="p.schedule_id"
      class="aag-row aag-sh-row"
      :data-kind="p.kind"
      :data-schedule-id="p.schedule_id"
      data-testid="aag-sh-row"
    >
      <div class="aag-row-main">
        <div class="aag-row-line">
          <span class="aag-sh-chip" :class="`aag-sh-${p.kind}`" data-testid="aag-sh-chip">{{ CHIP[p.kind] }}</span>
          <span class="aag-row-name" :title="p.name">{{ p.name }}</span>
        </div>
        <p class="aag-row-error" data-testid="aag-sh-detail">{{ detail(p) }}</p>
        <p v-if="p.last_error && p.kind !== 'missed'" class="aag-row-error aag-sh-error" :title="p.last_error" data-testid="aag-sh-error">{{ shorten(p.last_error) }}</p>
        <div class="aag-row-meta">{{ scopeText(p) }}</div>
        <div v-if="openHistory.has(p.schedule_id)" class="aag-sh-history" data-testid="aag-sh-history">
          <p v-if="historyOf(p).status === 'loading'" class="aag-row-meta" role="status">Loading history…</p>
          <p v-else-if="historyOf(p).status === 'failed'" class="aag-row-error" role="status">History could not be loaded.</p>
          <p v-else-if="!historyOf(p).items.length" class="aag-row-meta">No runs recorded.</p>
          <ul v-else class="aag-sh-history-list">
            <li v-for="x in historyOf(p).items" :key="x.execution_id">
              <span class="aag-sh-hist-time">{{ when(x.actual_time || x.scheduled_time) }}</span>
              <span class="aag-sh-hist-status">{{ x.status }}</span>
              <span v-if="x.error_message" class="aag-sh-hist-text">{{ shorten(x.error_message, 160) }}</span>
            </li>
          </ul>
        </div>
      </div>
      <div class="aag-row-actions">
        <button
          v-if="p.kind === 'auto_paused'"
          type="button"
          class="aag-btn aag-btn-primary"
          :disabled="store.resuming.has(p.schedule_id)"
          :aria-label="`Resume ${p.name}`"
          data-testid="aag-sh-resume"
          @click="resume(p)"
        >{{ store.resuming.has(p.schedule_id) ? 'Resuming…' : 'Resume' }}</button>
        <PortfolioIconButton
          v-if="p.can_open"
          icon="pane"
          primary
          data-aag-open
          :label="`Open in turn panel: ${p.session_name || 'session'} for ${p.name}`"
          tooltip="Open in turn panel"
          data-testid="aag-sh-open"
          @click="open(p, $event.currentTarget)"
        />
        <button
          type="button"
          class="aag-btn"
          :aria-expanded="openHistory.has(p.schedule_id) ? 'true' : 'false'"
          :aria-label="`History of ${p.name}`"
          data-testid="aag-sh-history-btn"
          @click="toggleHistory(p)"
        >History</button>
      </div>
    </li>
  </AagSection>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AagSection from './AagSection.vue'
import PortfolioIconButton from '@/components/portfolio/PortfolioIconButton.vue'
import { useScheduleHealthStore } from '@/stores/scheduleHealth'
import { useUIStore } from '@/stores/ui'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { shorten } from '@/utils/atAGlance'
import { useVanishFocus } from '@/composables/useVanishFocus'
import { getRelativeTime } from '@/utils/time'

// Issue #2638 (AG10): failing, auto-paused and missed schedules of all projects, or "All M schedules healthy". Schedules with their
// own ephemeral session and script schedules without a session offer History instead of Open. Errors and names are plain text.
const CHIP = { auto_paused: 'Auto-paused', failing: 'Failing', missed: 'Missed' }
const CAUSE = {
  downtime: 'came due while the server was down',
  still_queued: 'the previous run was still queued',
  still_running: 'the previous run was still running',
  session_busy: 'its session was busy',
  session_waiting: 'its session was waiting for an answer',
  session_error: 'its session was in error',
}

const store = useScheduleHealthStore()
useVanishFocus({ sectionKind: 'schedule-health', rowAttr: 'data-schedule-id', keys: () => store.problems.map((p) => p.schedule_id) })
const uiStore = useUIStore()
const actions = useAtAGlanceActions()
const openHistory = ref(new Set())

// While the app data is still loading the watcher below loads the list when it arrives: one request on a cold load.
onMounted(() => store.activate(uiStore.appDataStatus !== 'loading' || store.status === 'loaded'))
onBeforeUnmount(() => store.deactivate())
// After a lost connection the app data is loaded again; the schedule list follows it.
watch(() => uiStore.appDataStatus, (s, prev) => { if (s === 'loaded' && prev && prev !== 'loaded') store.load() })
// A failed app data load must not leave the section waiting for it.
watch(() => uiStore.appDataStatus, (s) => { if (s === 'failed' && store.status === 'idle') store.load() })

const sectionStatus = computed(() => (store.status === 'loaded' ? 'loaded' : store.status === 'failed' ? 'failed' : 'loading'))
const healthy = computed(() => Math.max(0, store.total - store.problems.length))
const description = computed(() =>
  store.status === 'loaded'
    ? `${healthy.value} of ${store.total} schedules healthy. Failing, auto-paused and missed schedules of all projects.`
    : 'Failing, auto-paused and missed schedules of all projects.'
)
const emptyText = computed(() =>
  store.total === 0 ? 'No schedules.' : `All ${store.total} schedules healthy.`
)

const when = (ts) => getRelativeTime(ts)
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

function detail(p) {
  if (p.kind === 'missed') {
    return `${plural(p.missed_count || 1, 'run', 'runs')} missed ${when(p.at)}: ${CAUSE[p.missed_cause] || 'it did not start in time'}.`
  }
  const failed = p.last_error_at ? `Last failure ${when(p.last_error_at)}.` : 'Last run failed.'
  if (p.kind === 'auto_paused') return `Paused after repeated failures. ${failed}`
  return `${failed} ${plural(p.retries_used, 'retry', 'retries')} used, ${p.retries_left} left.`
}
function scopeText(p) {
  const parts = [p.session_name, p.project_name || 'No project'].filter(Boolean)
  return parts.join(' · ')
}
const historyOf = (p) => store.history.get(p.schedule_id) || { status: 'loading', items: [] }

function toggleHistory(p) {
  const next = new Set(openHistory.value)
  if (next.has(p.schedule_id)) next.delete(p.schedule_id)
  else {
    next.add(p.schedule_id)
    store.loadHistory(p)
  }
  openHistory.value = next
}

function open(p, opener) {
  actions.host.openPanel(p.session_id, {
    opener,
    fallback: () => document.querySelector('[data-aag-heading="schedule-health"]'),
  })
}

async function resume(p) {
  const toast = actions.host.actions.toasts
  const res = await store.resume(p)
  if (res.ok) toast?.push({ kind: 'success', text: `Resumed ${p.name}.` })
  else toast?.push({ kind: 'danger', text: `Could not resume ${p.name}: ${res.message}` })
}
</script>

<style>
.aag-sh-chip {
  flex: none;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-left-width: 4px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 20px;
  color: var(--pf-text);
  background: var(--pf-row-bg);
}
.aag-sh-failing { border-left-color: var(--pf-st-error); }
.aag-sh-auto_paused { border-left-color: var(--pf-st-paused); }
.aag-sh-missed { border-left-color: var(--pf-st-unread-edge); }
.aag-sh-row .aag-row-line { align-items: center; }
.aag-sh-error { color: var(--pf-muted); }
.aag-sh-history { margin-top: 6px; border-top: 1px dashed var(--pf-line); padding-top: 6px; font-size: 12px; }
.aag-sh-history-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.aag-sh-history-list li { display: flex; flex-wrap: wrap; gap: 4px 8px; overflow-wrap: anywhere; }
.aag-sh-hist-time, .aag-sh-hist-status { color: var(--pf-muted); }
</style>
