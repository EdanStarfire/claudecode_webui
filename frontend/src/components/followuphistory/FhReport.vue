<template>
  <div data-testid="fh-report">
    <p v-if="status === 'loading' && !report" class="fh-note" role="status" data-testid="fh-loading">Loading the report…</p>
    <div v-else-if="status === 'unavailable'" class="fh-banner" role="status" data-testid="fh-unavailable">The report is unavailable because analytics is not running. The All view still works.</div>
    <div v-else-if="status === 'error' && !report" class="fh-banner" data-testid="fh-error">
      Could not load the report. <button type="button" class="fh-link" @click="reload">Retry</button>
    </div>
    <template v-if="report">
      <div v-if="report.period.starts_before_data" class="fh-banner" role="status" data-testid="fh-before-data">
        <template v-if="report.data_complete_from > 0">Your actions have been recorded since {{ longDate(report.data_complete_from) }}.</template>
        <template v-else>Your actions were not recorded for the whole period.</template>
        This period starts earlier, so the counts of your own activity (responses, turns you started, agent asked first) are lower bounds.
      </div>
      <p class="fh-note" data-testid="fh-period-line">
        {{ periodText(report.period) }} · {{ report.days }} whole days, today included.
        <span data-testid="fh-no-action">{{ plural(report.open_without_action, 'open follow-up') }} had no action in this period and {{ report.open_without_action === 1 ? 'is' : 'are' }} not listed.</span>
      </p>
      <p v-if="!report.previous_period.available" class="fh-note" data-testid="fh-no-compare">No comparison with the previous {{ report.days }} days: that period starts before the recorded data.</p>

      <ul class="fh-tiles" aria-label="Totals of the period" data-testid="fh-tiles">
        <li v-for="t in tiles" :key="t.key" class="fh-tile" :data-testid="`fh-tile-${t.key}`">
          <span class="fh-tile-label">{{ t.label }}</span>
          <span class="fh-tile-value">{{ t.value }}</span>
          <span class="fh-tile-sub">{{ t.sub }}</span>
          <span v-if="t.compare.dir !== 'none'" class="fh-tile-cmp" :data-dir="t.compare.dir" data-testid="fh-compare"><span aria-hidden="true">{{ t.compare.arrow }}</span> {{ t.compare.text }}</span>
        </li>
      </ul>

      <section class="fh-section" aria-labelledby="fh-completed-h" data-testid="fh-completed">
        <div class="fh-h2-row">
          <h2 id="fh-completed-h" class="fh-h2">Completed by project <span class="fh-muted">({{ report.completed_with_actions.total }})</span></h2>
          <button type="button" class="fh-btn" :disabled="copying" data-testid="fh-copy" @click="copyText">{{ copying ? 'Copying…' : 'Copy as text' }}</button>
        </div>
        <p class="fh-sr" role="status" aria-live="polite" data-testid="fh-copy-live">{{ copyLive }}</p>
        <p v-if="copyState === 'error'" class="fh-note" data-testid="fh-copy-error">Could not copy. Select the text below instead.</p>
        <details v-if="copied" class="fh-copied" :open="copyState === 'error'" data-testid="fh-copied">
          <summary class="fh-link">{{ copyState === 'error' ? 'Text to copy' : 'Copied text' }}</summary>
          <pre class="fh-pre" data-testid="fh-copied-text">{{ copied }}</pre>
        </details>
        <p v-if="!report.completed_with_actions.items.length" class="fh-note" data-testid="fh-completed-empty">Nothing was completed in this period.</p>
        <div v-for="g in completedGroups" :key="g.key" class="fh-group" data-testid="fh-completed-group">
          <h3 class="fh-h3">{{ g.name }} <span class="fh-muted">({{ g.items.length }})</span></h3>
          <ul class="fh-list">
            <li v-for="it in g.items" :key="it.followup_id" class="fh-item" data-testid="fh-completed-item">
              <FhTitle :row="it" :period="report.period" />
              <span class="fh-meta">
                <span>{{ sessionLabel(it) }}<span v-if="it.session_deleted" class="fh-tag">session deleted</span></span>
                <span>Closed {{ closedByText(it) }} on {{ shortDate(it.closed_at) }}</span>
                <span>{{ plural(it.action_count, 'action') }}</span>
              </span>
              <span v-if="it.close_reason" class="fh-reason">Reason: {{ it.close_reason }}</span>
            </li>
          </ul>
        </div>
        <p v-if="report.completed_with_actions.total > report.completed_with_actions.items.length" class="fh-note" data-testid="fh-completed-more">
          Showing the {{ report.completed_with_actions.items.length }} with the most actions of {{ report.completed_with_actions.total }}. The All view lists every one.
        </p>
      </section>

      <section class="fh-section" aria-labelledby="fh-moved-h" data-testid="fh-moved">
        <h2 id="fh-moved-h" class="fh-h2">Moved, still open <span class="fh-muted">({{ report.open_with_actions.total }})</span></h2>
        <p v-if="!report.open_with_actions.items.length" class="fh-note" data-testid="fh-moved-empty">No open follow-up had an action in this period.</p>
        <ul class="fh-list">
          <li v-for="it in report.open_with_actions.items" :key="it.followup_id" class="fh-item" data-testid="fh-moved-item">
            <FhTitle :row="it" :period="report.period" />
            <span class="fh-meta">
              <span data-testid="fh-moved-who">{{ whoNext(it) }}</span>
              <span>{{ sessionLabel(it) }}<span v-if="it.session_deleted" class="fh-tag">session deleted</span></span>
              <span>Last action {{ shortDate(it.last_action_at) }}</span>
              <span>{{ plural(it.action_count, 'action') }}</span>
            </span>
          </li>
        </ul>
        <p v-if="report.open_with_actions.total > report.open_with_actions.items.length" class="fh-note">
          Showing the {{ report.open_with_actions.items.length }} with the most actions of {{ report.open_with_actions.total }}. The All view lists every one.
        </p>
      </section>

      <section class="fh-section" aria-labelledby="fh-activity-h" data-testid="fh-activity">
        <h2 id="fh-activity-h" class="fh-h2">Your activity per day</h2>
        <FhChart title="Your activity per day" :days="report.per_day" :series="ACTIVITY_SERIES" testid="fh-chart-activity" />
      </section>

      <section class="fh-section" aria-labelledby="fh-step-h" data-testid="fh-step">
        <h2 id="fh-step-h" class="fh-h2">Where you stepped in</h2>
        <p class="fh-note" data-testid="fh-step-note">
          Counts per session, most turns you started first. “Turns you started” are messages you sent that began a turn, “Follow-ups” are your answers to follow-ups and
          “Prompts” are the permission requests and questions you answered. A one-off session such as a review naturally has few follow-ups, so a low count says nothing by itself.
        </p>
        <p v-if="!steps.length" class="fh-note" data-testid="fh-step-empty">No activity of yours was recorded in this period.</p>
        <table v-else class="fh-steps">
          <thead><tr><th scope="col">Session</th><th scope="col" class="fh-num">Turns you started</th><th scope="col" class="fh-num">Follow-ups</th><th scope="col" class="fh-num">Prompts</th></tr></thead>
          <tbody>
            <tr v-for="r in shownSteps" :key="r.session_id" data-testid="fh-step-row">
              <th scope="row">
                <button v-if="actions.canOpen(r)" type="button" class="fh-link" @click="actions.openSession(r, $event.currentTarget)">{{ sessionLabel(r) }}</button>
                <span v-else>{{ sessionLabel(r) }}<span v-if="r.session_deleted" class="fh-tag">session deleted</span></span>
                <span class="fh-muted fh-proj">{{ projectLabel(r) }}</span>
              </th>
              <td class="fh-num" data-label="Turns you started">{{ r.turn_started }}</td>
              <td class="fh-num" data-label="Follow-ups">{{ r.followup_response }}</td>
              <td class="fh-num" data-label="Prompts">{{ r.prompt_answered }}</td>
            </tr>
            <tr v-if="report.per_session_other" data-testid="fh-step-other">
              <th scope="row">Other sessions ({{ report.per_session_other.sessions }})</th>
              <td class="fh-num" data-label="Turns you started">{{ report.per_session_other.turn_started }}</td>
              <td class="fh-num" data-label="Follow-ups">{{ report.per_session_other.followup_response }}</td>
              <td class="fh-num" data-label="Prompts">{{ report.per_session_other.prompt_answered }}</td>
            </tr>
          </tbody>
        </table>
        <button v-if="steps.length > shownSteps.length" type="button" class="fh-btn" data-testid="fh-step-more" @click="stepLimit += 25">Show {{ Math.min(25, steps.length - shownSteps.length) }} more of {{ steps.length - shownSteps.length }}</button>
      </section>

      <section class="fh-section" aria-labelledby="fh-flow-h" data-testid="fh-flow">
        <h2 id="fh-flow-h" class="fh-h2">New and completed per day</h2>
        <FhChart title="New and completed per day" :days="report.per_day" :series="FLOW_SERIES" testid="fh-chart-flow" />
      </section>
    </template>
  </div>
</template>

<script setup>
import { computed, inject, ref, watch } from 'vue'
import { apiGet } from '@/utils/api'
import { useFollowupHistoryStore } from '@/stores/followupHistory'
import {
  ACTIVITY_SERIES, FLOW_SERIES, buildCopyText, buildTiles, closedByText, groupByProject, longDate, periodText, plural, projectLabel,
  sessionLabel, shortDate, stepRows, whoNext,
} from '@/utils/followupHistory'
import FhChart from './FhChart.vue'
import FhTitle from './FhTitle.vue'

// Issue #2675: the Report view. ONE request for everything on screen; tiles, lists and both charts read the same response, so they agree.
// "Copy as text" is the only extra read (complete lists of the two groups, at the click).
const props = defineProps({ days: { type: Number, required: true } })
const store = useFollowupHistoryStore()
const actions = inject('fhActions')
const report = computed(() => (store.reportStatus === 'ready' || store.report ? store.report : null))
const status = computed(() => store.reportStatus)
const tiles = computed(() => buildTiles(report.value))
const completedGroups = computed(() => groupByProject(report.value?.completed_with_actions.items))
const steps = computed(() => stepRows(report.value?.per_session))
const stepLimit = ref(25)
const shownSteps = computed(() => steps.value.slice(0, stepLimit.value))
const reload = () => store.load('report', props.days)

const copying = ref(false)
const copied = ref('')
const copyState = ref('') // '' | ok | error
const copyLive = ref('')
watch(() => props.days, () => { stepLimit.value = 25; copied.value = ''; copyState.value = ''; reload() }, { immediate: true })
async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch { return false }
}
async function copyText() {
  const r = report.value
  if (!r || copying.value) return
  copying.value = true
  copyState.value = ''
  copyLive.value = ''
  try {
    const base = { days: r.days, limit: 200 }
    const [done, waiting] = await Promise.all([
      apiGet('/api/followups/actions', { params: { ...base, status: 'done' } }),
      apiGet('/api/followups/actions', { params: { ...base, status: 'open,snoozed,replied', direction: 'others' } }),
    ])
    const sortByAction = (list) => [...(list || [])].sort((a, b) => (b.action_count - a.action_count) || String(b.last_action_at).localeCompare(String(a.last_action_at)))
    copied.value = buildCopyText({
      period: r.period, days: r.days, completed: sortByAction(done.followups), waiting: sortByAction(waiting.followups),
      completedTotal: done.total, waitingTotal: waiting.total,
    })
    const ok = await writeClipboard(copied.value)
    copyState.value = ok ? 'ok' : 'error'
    copyLive.value = ok ? 'Copied the report as text.' : 'Copy failed.'
  } catch {
    copyState.value = 'error'
    copied.value = ''
    copyLive.value = 'Could not read the lists to copy.'
  } finally {
    copying.value = false
  }
}
</script>

<style scoped>
.fh-tiles { list-style: none; margin: 0 0 16px; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.fh-tile { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border: 1px solid var(--pf-line); border-radius: 8px; background: var(--pf-card); min-width: 0; }
.fh-tile-label { font-size: 12px; color: var(--pf-muted); }
.fh-tile-value { font-size: 26px; font-weight: 600; line-height: 1.1; }
.fh-tile-sub { font-size: 12px; color: var(--pf-muted); overflow-wrap: anywhere; }
.fh-tile-cmp { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.fh-h3 { font-size: 13px; font-weight: 600; margin: 12px 0 2px; }
.fh-item { display: flex; flex-direction: column; gap: 2px; padding: 8px 0; border-top: 1px solid var(--pf-line); min-width: 0; font-size: 13px; }
.fh-item:first-child { border-top: 0; }
.fh-meta { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: 12px; color: var(--pf-muted); }
.fh-reason { font-size: 12px; color: var(--pf-muted); overflow-wrap: anywhere; }
.fh-pre { margin: 4px 0 8px; padding: 8px; max-height: 260px; overflow: auto; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.fh-copied { margin: 4px 0; font-size: 12px; }
.fh-steps { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 8px; }
.fh-steps th, .fh-steps td { padding: 6px 6px; border-top: 1px solid var(--pf-line); text-align: left; vertical-align: top; font-weight: 400; }
.fh-steps thead th { font-weight: 600; font-size: 12px; border-top: 0; }
.fh-steps tbody th { overflow-wrap: anywhere; }
.fh-steps .fh-num { text-align: right; white-space: nowrap; }
.fh-proj { display: block; font-size: 11px; }
@media (max-width: 860px) { .fh-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 480px) {
  .fh-tile-value { font-size: 22px; }
  .fh-steps thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .fh-steps tr { display: block; padding: 6px 0; border-top: 1px solid var(--pf-line); }
  .fh-steps th, .fh-steps td { display: block; border-top: 0; padding: 1px 0; text-align: left; }
  .fh-steps td.fh-num { text-align: left; }
  .fh-steps td::before { content: attr(data-label) ': '; color: var(--pf-muted); }
}
</style>
