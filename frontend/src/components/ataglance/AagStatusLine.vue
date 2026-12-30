<template>
  <section class="aag-fs" aria-label="Fleet status" data-testid="aag-fleet-status">
    <p class="visually-hidden" role="status" aria-live="polite" data-testid="aag-fs-live">{{ announced }}</p>
    <div class="aag-fs-top">
      <p class="aag-fs-sentence" data-testid="aag-fs-sentence">{{ text }}</p>
      <p class="aag-fs-beside">
        <span data-testid="aag-fs-last">{{ lastText }}</span>
        <span v-if="nextText" data-testid="aag-fs-next">{{ nextText }}</span>
      </p>
    </div>
    <ul class="aag-fs-counts">
      <li v-for="c in chips" :key="c.key">
        <button
          type="button"
          class="aag-fs-chip"
          :class="[`aag-fs-${c.key}`, { 'aag-fs-open': openKind === c.key }]"
          :aria-expanded="c.list ? String(openKind === c.key) : null"
          :aria-controls="c.list ? panelId : null"
          :data-testid="`aag-fs-${c.key}`"
          :data-aag-fs-chip="c.key"
          @click="onChip(c)"
        >
          <PortfolioStatusDot :status="c.dot" aria-hidden="true" />
          <span class="aag-fs-label">{{ c.label }}</span>
          <span class="aag-fs-num">{{ c.count }}</span>
          <span v-if="c.quiet" class="aag-fs-quiet" data-testid="aag-fs-quiet-count">| {{ c.quiet }} quiet</span>
        </button>
      </li>
    </ul>
    <div v-if="openKind" :id="panelId" class="aag-fs-panel" role="region" :aria-label="`${LABEL[openKind]} sessions`" data-testid="aag-fs-list" @keydown.esc.stop="closeList(true)">
      <div v-if="openKind === 'working'" class="aag-fs-setting">
        <label for="aag-fs-quiet-input">Quiet after</label>
        <input
          id="aag-fs-quiet-input"
          v-model="quietInput"
          class="aag-fs-input"
          type="number"
          inputmode="numeric"
          :min="QUIET_MIN"
          :max="QUIET_MAX"
          step="1"
          :disabled="saving"
          data-testid="aag-fs-quiet-input"
          @change="saveQuiet"
        />
        <span>minutes without activity</span>
        <span v-if="quietError" class="aag-fs-error" role="alert" data-testid="aag-fs-quiet-error">{{ quietError }}</span>
      </div>
      <ul v-if="rows.length" class="aag-fs-rows">
        <li v-for="r in rows" :key="r.session.session_id" class="aag-fs-row" :data-aag-fs-row="r.session.session_id" data-testid="aag-fs-row">
          <button type="button" class="aag-fs-hit" @click="open(r, $event.currentTarget)">
            <PortfolioStatusDot :status="dotOf(r.session)" />
            <span class="aag-fs-main">
              <span class="aag-fs-line">
                <span class="aag-fs-name" :title="r.session.name">{{ r.session.name || r.session.session_id }}</span>
                <span class="aag-fs-project">{{ r.projectName || 'No project' }}</span>
                <span v-if="r.quiet" class="aag-fs-flag" data-testid="aag-fs-flag">Quiet</span>
              </span>
              <span v-if="r.doing" class="aag-fs-doing" data-testid="aag-fs-doing">{{ r.doing }}</span>
              <span class="aag-fs-meta">{{ metaOf(r) }}</span>
            </span>
          </button>
        </li>
      </ul>
      <p v-else class="aag-fs-none">No sessions.</p>
    </div>
  </section>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PortfolioStatusDot from '../portfolio/PortfolioStatusDot.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { useFollowUpsStore } from '@/stores/followups'
import { useScheduleHealthStore } from '@/stores/scheduleHealth'
import { useFleetStatusStore, REFRESH_MS } from '@/stores/fleetStatus'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { assignSessions } from '@/utils/portfolioScope'
import { displayStatus } from '@/utils/portfolioStatus'
import { buildFleetStatus, sentence, formatAgo, formatSpan, formatNextRun, QUIET_MIN, QUIET_MAX } from '@/utils/fleetStatus'

// Issue #2681: the fleet status line (above the digest): sentence, last activity, next scheduled run and five exclusive counts.
// Counts come from the session store (live events); only the activity times need `GET /api/fleet-status` (one request every 15 s
// while the page is visible, whatever the number of sessions). The times tick locally outside the live region; the live region
// carries the sentence and counts only, after they have been stable for ANNOUNCE_MS.
const ANNOUNCE_MS = 4000
const LABEL = { working: 'Working', waiting: 'Waiting on you', error: 'Error', idle: 'Idle', off: 'Off' }
const DOT = {
  working: { state: 'active', is_processing: true }, waiting: { state: 'paused' }, error: { state: 'error' },
  idle: { state: 'active', is_processing: false }, off: { state: 'terminated' },
}
const panelId = `aag-fs-panel-${Math.random().toString(36).slice(2, 8)}`

const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const uiStore = useUIStore()
const store = useAtAGlanceStore()
const followUps = useFollowUpsStore()
const health = useScheduleHealthStore()
const fleet = useFleetStatusStore()
const actions = useAtAGlanceActions()

const nowMs = ref(Date.now())
const serverNow = computed(() => nowMs.value - fleet.skewMs)

const projects = computed(() => Array.from(projectStore.projects.values()))
const grouped = computed(() => assignSessions(projects.value, Array.from(sessionStore.sessions.values())))
const projectNames = computed(() => new Map(projects.value.map((p) => [p.project_id, p.name || 'Project'])))
const snapshot = computed(() =>
  buildFleetStatus({
    grouped: grouped.value,
    projectNames: projectNames.value,
    activity: fleet.activity,
    nowMs: serverNow.value,
    thresholdMin: fleet.thresholdMin,
  })
)

// "You're caught up" only when every section it depends on has loaded and is empty.
const loaded = computed(() => uiStore.appDataStatus === 'loaded' && followUps.status === 'loaded' && health.status === 'loaded')
const caughtUp = computed(() => {
  if (!loaded.value) return false
  const lists = followUps.lists(actions.followUps.today.value)
  return (
    store.blocking.length === 0 &&
    store.unread.length === 0 &&
    lists.next.length + lists.undelivered.length + actions.followUps.orphans.value.length === 0 &&
    lists.waiting.length === 0 &&
    health.problems.length === 0
  )
})

const text = computed(() => sentence(snapshot.value.counts.working, caughtUp.value))
const chips = computed(() => {
  const { counts, quiet } = snapshot.value
  const defs = [
    { key: 'working', list: true, quiet },
    { key: 'waiting', list: false },
    { key: 'error', list: false },
    { key: 'idle', list: true },
    { key: 'off', list: true },
  ]
  return defs
    .filter((d) => (d.key !== 'waiting' && d.key !== 'error') || counts[d.key] > 0)
    .map((d) => ({ ...d, label: LABEL[d.key], count: counts[d.key], dot: displayStatus(DOT[d.key]) }))
})

const lastText = computed(() => {
  const last = snapshot.value.lastActivityMs
  return last === null ? 'No activity yet' : `Last activity ${formatAgo(serverNow.value - last)}`
})
const nextText = computed(() => {
  if (health.status !== 'loaded') return ''
  return Number.isFinite(health.nextRun) && health.nextRun !== null
    ? `Next scheduled run ${formatNextRun(health.nextRun, nowMs.value)}`
    : 'No scheduled runs'
})

// Polite announcements: the plain summary, once it has not changed for ANNOUNCE_MS (never the ticking times).
const summary = computed(() => `${text.value}. ${chips.value.map((c) => `${c.label} ${c.count}${c.quiet ? `, ${c.quiet} quiet` : ''}`).join(', ')}.`)
const announced = ref('')
let announceTimer = null
// Nothing is announced before the app data is loaded (the first numbers would be wrong); later changes are announced after the delay.
watch(
  [summary, () => uiStore.appDataStatus],
  ([value, status]) => {
    clearTimeout(announceTimer)
    if (status !== 'loaded') return
    if (!announced.value) announced.value = value
    else announceTimer = setTimeout(() => { announced.value = value }, ANNOUNCE_MS)
  },
  { immediate: true }
)

// Lists: one state at a time, open and close by click or keyboard (Esc returns to the count).
const openKind = ref(null)
const rows = computed(() => (openKind.value ? snapshot.value.lists[openKind.value] || [] : []))
function closeList(refocus) {
  const kind = openKind.value
  openKind.value = null
  if (refocus && kind) nextTick(() => document.querySelector(`[data-aag-fs-chip="${kind}"]`)?.focus())
}
function jump(kind) {
  const target = document.querySelector('[data-aag-heading="blocking"]')
  if (!target) return
  const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  target.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'auto', block: 'start' })
  target.focus({ preventScroll: true })
}
function onChip(chip) {
  if (!chip.list) {
    closeList(false)
    jump(chip.key)
    return
  }
  openKind.value = openKind.value === chip.key ? null : chip.key
}

const dotOf = (session) => displayStatus(session)
function metaOf(r) {
  const ago = (ms) => formatAgo(serverNow.value - ms)
  if (openKind.value === 'working') {
    const parts = [r.startMs !== null ? `Running ${formatSpan(serverNow.value - r.startMs)}` : 'Running']
    if (r.startedBy) parts.push(r.startedBy)
    parts.push(r.lastMs !== null ? `last active ${ago(r.lastMs)}` : 'no activity yet')
    return parts.join(' · ')
  }
  return r.lastMs !== null ? `Last ran ${ago(r.lastMs)}` : 'Has not run yet'
}
function open(r, opener) {
  actions.host.openPanel(r.session.session_id, {
    opener,
    fallback: () => document.querySelector(`[data-aag-fs-chip="${openKind.value || 'working'}"]`),
  })
}

// Quiet threshold setting (1 to 120 minutes, saved on the server, applies at once).
const quietInput = ref(String(fleet.thresholdMin))
const quietError = ref('')
const saving = ref(false)
watch(() => fleet.thresholdMin, (v) => { quietInput.value = String(v) })
async function saveQuiet() {
  const n = Number(quietInput.value)
  saving.value = true
  quietError.value = await fleet.setThreshold(n)
  saving.value = false
  if (quietError.value) quietInput.value = String(fleet.thresholdMin)
}

// Data: schedule health (next run) is shared with the Schedule health section; fleet activity every REFRESH_MS while visible.
let clock = null
let refresh = null
const stop = () => { clearInterval(clock); clearInterval(refresh); clock = refresh = null }
function start() {
  stop()
  nowMs.value = Date.now()
  clock = setInterval(() => { nowMs.value = Date.now() }, 1000)
  refresh = setInterval(() => fleet.load(), REFRESH_MS)
}
function onVisibility() {
  if (document.hidden) stop()
  else { fleet.load(); start() }
}
onMounted(() => {
  health.activate(uiStore.appDataStatus !== 'loading' || health.status === 'loaded')
  document.addEventListener('visibilitychange', onVisibility)
  if (!document.hidden) { fleet.load(); start() }
})
onBeforeUnmount(() => {
  stop()
  clearTimeout(announceTimer)
  health.deactivate()
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<style scoped>
.aag-fs {
  margin: 0 0 12px;
  padding: 10px 12px;
  background: var(--pf-card);
  border: 1px solid var(--pf-line);
  border-radius: 8px;
  color: var(--pf-text);
  min-width: 0;
}
.aag-fs-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px; min-width: 0; }
.aag-fs-sentence { margin: 0; font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.aag-fs-beside { margin: 0; display: flex; flex-wrap: wrap; gap: 2px 16px; font-size: 12px; color: var(--pf-muted); min-width: 0; }
.aag-fs-counts { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 6px; }
.aag-fs-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 2px 10px;
  border: 1px solid var(--pf-line);
  border-radius: 16px;
  background: transparent;
  color: var(--pf-text);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.aag-fs-chip:hover { background: var(--pf-accent-soft); }
.aag-fs-chip:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.aag-fs-open { background: var(--pf-accent-soft); border-color: var(--pf-accent); }
.aag-fs-num { font-weight: 600; }
.aag-fs-quiet { color: var(--pf-muted); }
.aag-fs-panel { margin-top: 8px; border-top: 1px solid var(--pf-line); padding-top: 8px; min-width: 0; }
.aag-fs-setting { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin-bottom: 6px; font-size: 12px; color: var(--pf-muted); }
.aag-fs-input { width: 4.5em; min-height: 28px; padding: 0 6px; border: 1px solid var(--pf-line); border-radius: 4px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; }
.aag-fs-input:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.aag-fs-error { flex: 1 0 100%; color: var(--pf-text); font-weight: 600; }
.aag-fs-rows { list-style: none; margin: 0; padding: 0; max-height: 320px; overflow-y: auto; overscroll-behavior: contain; }
.aag-fs-row + .aag-fs-row { border-top: 1px solid var(--pf-line); }
.aag-fs-hit {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 6px 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.aag-fs-hit:hover { background: var(--pf-accent-soft); }
.aag-fs-hit:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
.aag-fs-hit > :first-child { margin-top: 3px; }
.aag-fs-main { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; }
.aag-fs-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.aag-fs-name { font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.aag-fs-project { flex: none; max-width: 40%; font-size: 12px; color: var(--pf-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aag-fs-flag { flex: none; padding: 0 6px; border: 1px solid var(--pf-st-paused); border-radius: 8px; font-size: 11px; font-weight: 600; }
.aag-fs-doing { font-size: 13px; overflow-wrap: anywhere; }
.aag-fs-meta { font-size: 12px; color: var(--pf-muted); overflow-wrap: anywhere; }
.aag-fs-none { margin: 0; font-size: 13px; color: var(--pf-muted); }
@media (pointer: coarse) {
  .aag-fs-chip { min-height: 44px; min-width: 44px; padding: 0 14px; }
  .aag-fs-hit { min-height: 44px; }
  .aag-fs-input { min-height: 44px; }
}
</style>
