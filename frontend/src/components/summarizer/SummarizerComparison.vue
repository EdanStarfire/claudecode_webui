<template>
  <div class="sc" v-bind="hostRootAttrs" data-testid="summarizer-comparison">
    <p class="text-muted small mb-3">
      Shadow mode: a summary is written for each eligible finished turn and shown only here. No headline anywhere else changes.
      Summaries are auto-generated and can be wrong, so each one sits next to a way to open the turn.
    </p>

    <p v-if="status?.limit_reached" class="alert alert-warning py-2 small" role="status" data-testid="summarizer-limit-notice">
      The daily limit of {{ status.daily_limit }} jobs is reached. Rule-based headlines are used until the next local day.
    </p>

    <section class="sc-totals" aria-labelledby="sc-totals-h" data-testid="summarizer-totals">
      <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
        <h2 id="sc-totals-h" class="h6 mb-0 me-auto">Totals</h2>
        <label class="small text-muted" for="sc-days">Period</label>
        <select id="sc-days" v-model.number="days" class="form-select form-select-sm sc-days" data-testid="summarizer-days" @change="loadStats">
          <option :value="7">7 days</option>
          <option :value="14">14 days</option>
          <option :value="30">30 days</option>
        </select>
        <button type="button" class="btn btn-outline-secondary btn-sm" data-testid="summarizer-refresh" @click="refresh">Refresh</button>
      </div>
      <p v-if="store.statsError" class="alert alert-danger py-2 small" role="alert">{{ store.statsError }}</p>
      <p v-else-if="!stats" class="text-muted small" role="status">Loading…</p>
      <template v-else>
        <div class="sc-tiles">
          <div class="sc-tile" data-testid="total-jobs">
            <div class="sc-tile-label">Jobs</div>
            <div class="sc-tile-value">{{ stats.totals.jobs }}</div>
            <div class="sc-tile-note">{{ stats.totals.done }} done · {{ stats.totals.skipped }} skipped</div>
          </div>
          <div class="sc-tile" data-testid="total-failed">
            <div class="sc-tile-label">Failed</div>
            <div class="sc-tile-value">{{ stats.totals.failed }}</div>
            <ul v-if="stats.by_reason.length" class="sc-reasons list-unstyled mb-0">
              <li v-for="r in stats.by_reason" :key="r.status + r.reason">
                {{ r.count }} × {{ reasonLabel(r.reason) }}<span v-if="r.status === 'skipped'"> (skipped)</span>
              </li>
            </ul>
            <div v-else class="sc-tile-note">No failures</div>
          </div>
          <div class="sc-tile" data-testid="total-median">
            <div class="sc-tile-label">Median time</div>
            <div class="sc-tile-value">{{ formatDuration(stats.median_duration_s) }}</div>
          </div>
          <div class="sc-tile" data-testid="total-cost">
            <div class="sc-tile-label">Cost</div>
            <div class="sc-tile-value">{{ formatCost(stats.totals.cost_usd) }}</div>
            <div class="sc-tile-note">{{ formatCost(costPerDay) }} per day</div>
          </div>
          <div class="sc-tile" data-testid="total-good">
            <div class="sc-tile-label">Marked Good</div>
            <div class="sc-tile-value">{{ formatShare(stats.good_share) }}</div>
            <div class="sc-tile-note">{{ stats.good }} Good · {{ stats.bad }} Bad of {{ stats.marked }} marked</div>
          </div>
          <div class="sc-tile" data-testid="total-asks">
            <div class="sc-tile-label">Asks marked Right</div>
            <div class="sc-tile-value">{{ formatShare(stats.asks.right_share) }}</div>
            <div class="sc-tile-note">{{ stats.asks.total }} asks · {{ stats.asks.right }} Right · {{ stats.asks.wrong }} Wrong of {{ stats.asks.marked }} marked</div>
            <div class="sc-tile-note" data-testid="total-asks-nofollowup">{{ stats.asks.right_without_followup }} Right without a follow-up from the agent</div>
          </div>
        </div>
        <ul v-if="stats.per_day.length" class="sc-days-list list-unstyled small mt-2 mb-0" data-testid="per-day" aria-label="Jobs and cost per day">
          <li v-for="d in stats.per_day" :key="d.day">
            <b>{{ d.day }}</b> · {{ d.jobs }} jobs<span v-if="d.failed"> ({{ d.failed }} failed)</span> · {{ formatCost(d.cost_usd) }}
          </li>
        </ul>
      </template>
    </section>

    <section class="mt-4" aria-labelledby="sc-jobs-h">
      <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
        <h2 id="sc-jobs-h" class="h6 mb-0 me-auto">Recent jobs</h2>
        <span v-if="stats" class="small" data-testid="summarizer-unmarked-count" role="status">{{ stats.unmarked }} unmarked</span>
        <label class="small text-muted" for="sc-filter">Show</label>
        <select id="sc-filter" v-model="filter" class="form-select form-select-sm sc-days" data-testid="summarizer-filter" @change="loadRows">
          <option value="">All</option>
          <option value="unmarked">Unmarked</option>
          <option value="done">Done</option>
          <option value="failed">Failed</option>
          <option value="skipped">Skipped</option>
        </select>
      </div>
      <p v-if="store.rowsState === 'error'" class="alert alert-danger py-2 small" role="alert">{{ store.rowsError }}</p>
      <p v-else-if="store.rowsState === 'loading' && !rows.length" class="text-muted small" role="status">Loading…</p>
      <p v-else-if="!rows.length" class="text-muted small" data-testid="summarizer-no-jobs">
        No jobs yet. A job is created for a finished, unread turn whose headline is the first sentence or heading of a long report.
      </p>
      <ol v-else class="list-unstyled mb-0 sc-rows" data-testid="summarizer-rows">
        <li v-for="row in rows" :key="row.job_id" class="sc-row" data-testid="summarizer-row" :data-status="row.status" :data-job-id="row.job_id">
          <div class="sc-meta">
            <span class="sc-when">{{ formatWhen(row.ts) }}</span>
            <span class="sc-session">{{ row.session_name || 'Deleted session' }} · turn {{ row.turn }}<span v-if="row.run != null"> · run {{ row.run }}</span></span>
            <span class="sc-status" :class="`is-${row.status}`" data-testid="row-status">
              <span aria-hidden="true">{{ row.status === 'done' ? '●' : row.status === 'failed' ? '▲' : '○' }}</span>
              {{ statusLabel(row.status) }}<template v-if="row.reason">: {{ reasonLabel(row.reason) }}</template>
            </span>
            <span class="sc-figures">{{ formatDuration(row.duration_s) }} · {{ formatCost(row.cost_usd) }}</span>
          </div>

          <div class="sc-body">
            <div class="sc-col" data-testid="row-rule">
              <div class="sc-label">Rule-based headline <span class="sc-chip">{{ row.rule }}</span></div>
              <p class="sc-text">{{ row.rule_headline }}</p>
            </div>
            <div class="sc-col" data-testid="row-summary">
              <div class="sc-label">Summary <span class="sc-chip">Auto-generated</span></div>
              <template v-if="row.status === 'done'">
                <p class="sc-text sc-headline">{{ row.headline }}</p>
                <p class="sc-sub"><span class="sc-chip">{{ outcomeLabel(row.outcome) }}</span></p>
                <ul v-if="row.changed?.length" class="sc-list" aria-label="Changed">
                  <li v-for="(c, i) in row.changed" :key="i">{{ c }}</li>
                </ul>
                <ul v-if="row.asks?.length" class="sc-list sc-asks" aria-label="Asks">
                  <li v-for="(a, i) in row.asks" :key="i">
                    <span class="sc-ask-what">Needs you: {{ a.what }}</span>
                    <q class="sc-quote">{{ a.quote }}</q>
                    <span class="sc-ask-meta">
                      <span class="btn-group btn-group-sm" role="group" :aria-label="`Is this ask right? ${a.what}`">
                        <button type="button" class="btn" :class="row.ask_marks?.[i] === 'right' ? 'btn-success' : 'btn-outline-secondary'" :aria-pressed="row.ask_marks?.[i] === 'right'"
                                data-testid="ask-right" @click="markAsk(row, i, 'right')"><span aria-hidden="true">✓ </span>Right</button>
                        <button type="button" class="btn" :class="row.ask_marks?.[i] === 'wrong' ? 'btn-danger' : 'btn-outline-secondary'" :aria-pressed="row.ask_marks?.[i] === 'wrong'"
                                data-testid="ask-wrong" @click="markAsk(row, i, 'wrong')"><span aria-hidden="true">✗ </span>Wrong</button>
                      </span>
                      <span v-if="row.agent_followup" class="sc-chip" data-testid="ask-followup">Agent recorded a follow-up in this turn</span>
                    </span>
                  </li>
                </ul>
                <p v-if="row.dropped_asks" class="sc-sub text-muted">{{ row.dropped_asks }} ask(s) dropped: quote not found in the final message.</p>
              </template>
              <p v-else class="sc-text text-muted">No summary text is kept for a {{ row.status }} job.</p>
            </div>
          </div>

          <div class="sc-actions">
            <div class="btn-group btn-group-sm" role="group" :aria-label="`Mark this summary`">
              <button type="button" class="btn" :class="row.mark === 'good' ? 'btn-success' : 'btn-outline-secondary'" :aria-pressed="row.mark === 'good'"
                      :disabled="row.status !== 'done'" data-testid="mark-good" @click="mark(row, 'good')">
                <span aria-hidden="true">✓ </span>Good
              </button>
              <button type="button" class="btn" :class="row.mark === 'bad' ? 'btn-danger' : 'btn-outline-secondary'" :aria-pressed="row.mark === 'bad'"
                      :disabled="row.status !== 'done'" data-testid="mark-bad" @click="mark(row, 'bad')">
                <span aria-hidden="true">✗ </span>Bad
              </button>
            </div>
            <button v-if="row.link" type="button" class="btn btn-outline-secondary btn-sm" data-testid="row-open-turn" @click="openTurn(row, $event.currentTarget)">Open turn</button>
            <span v-else class="small text-muted" data-testid="row-no-turn">{{ row.session_name ? 'Turn is from an earlier run' : 'Session deleted' }}</span>
            <button v-if="row.debug" type="button" class="btn btn-outline-secondary btn-sm" :aria-expanded="openDebug === row.job_id" data-testid="row-debug"
                    @click="toggleDebug(row)">
              {{ openDebug === row.job_id ? 'Hide input and output' : 'Input and output' }}
            </button>
          </div>
          <p v-if="markError && markErrorFor === row.job_id" class="alert alert-danger py-1 small mt-2 mb-0" role="alert">{{ markError }}</p>

          <div v-if="openDebug === row.job_id" class="sc-debug" data-testid="row-debug-panel">
            <p v-if="debugState(row).state === 'loading'" class="small text-muted" role="status">Loading…</p>
            <p v-else-if="debugState(row).state === 'error'" class="small text-muted mb-0" role="status">{{ debugState(row).error }}</p>
            <template v-else>
              <div class="sc-label">Input (exact message sent)</div>
              <pre class="sc-pre" data-testid="debug-input">{{ debugState(row).input }}</pre>
              <div class="sc-label">Raw output</div>
              <pre class="sc-pre" data-testid="debug-output">{{ debugState(row).rawOutput }}</pre>
            </template>
          </div>
        </li>
      </ol>
      <button v-if="store.hasMore" type="button" class="btn btn-outline-secondary btn-sm mt-3" :disabled="store.rowsState === 'loading'" data-testid="summarizer-more"
              @click="loadMore">Load more</button>
    </section>
    <TurnPanelLayer />
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { provideTurnPanelHost } from '@/composables/useTurnPanelHost'
import { useSummarizerStore } from '@/stores/summarizer'
import {
  formatCost, formatDuration, formatShare, formatWhen, outcomeLabel, reasonLabel, statusLabel,
} from '@/utils/summarizerComparison'
import TurnPanelLayer from '../portfolio/TurnPanelLayer.vue'

// Issue #2731: the page hosts the turn panel (like At a Glance), so it stays mounted behind it: rows, scroll, filter and period
// are untouched when the panel closes, and focus returns to the row's Open turn button.
const { hostRootAttrs, openPanel } = provideTurnPanelHost({ routeName: 'settings-summarizer-comparison' })

const store = useSummarizerStore()
const days = ref(14)
const filter = ref('')
const openDebug = ref(null)
const markError = ref('')
const markErrorFor = ref(null)

const status = computed(() => store.status)
const stats = computed(() => store.stats)
const rows = computed(() => store.rows)
const costPerDay = computed(() => (stats.value ? stats.value.totals.cost_usd / Math.max(stats.value.days, 1) : null))

const loadStats = () => store.loadStats(days.value)
const rowQuery = () => (filter.value === 'unmarked' ? { unmarked: true } : { status: filter.value || null })
const loadRows = () => store.loadRows(rowQuery())
const loadMore = () => store.loadRows({ more: true, ...rowQuery() })

function openTurn(row, opener) {
  openPanel(row.session_id, { opener, turn: row.turn, fallback: () => document.querySelector(`[data-job-id="${row.job_id}"] [data-testid="row-open-turn"]`) })
}
const debugState = (row) => store.debugByJob.get(row.job_id) || { state: 'loading', input: '', rawOutput: '', error: '' }

function refresh() {
  store.loadStatus()
  loadStats()
  loadRows()
}

async function mark(row, value) {
  markError.value = ''
  markErrorFor.value = null
  try {
    await store.setMark(row.job_id, row.mark === value ? null : value) // pressing the active mark clears it
    loadStats()
  } catch (e) {
    markError.value = e?.message || 'Could not save the mark'
    markErrorFor.value = row.job_id
  }
}

async function markAsk(row, index, value) {
  markError.value = ''
  markErrorFor.value = null
  try {
    await store.setAskMark(row.job_id, index, row.ask_marks?.[index] === value ? null : value)
    loadStats()
  } catch (e) {
    markError.value = e?.message || 'Could not save the mark'
    markErrorFor.value = row.job_id
  }
}

function toggleDebug(row) {
  if (openDebug.value === row.job_id) {
    openDebug.value = null
    return
  }
  openDebug.value = row.job_id
  store.loadDebug(row.job_id)
}

onMounted(refresh)
</script>

<style scoped>
.sc { max-width: 1100px; }
.sc-days { width: auto; min-width: 7rem; }
.sc-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr)); gap: 0.75rem; }
.sc-tile { border: 1px solid var(--bs-border-color); border-radius: 0.5rem; padding: 0.6rem 0.75rem; background: var(--bs-tertiary-bg); min-width: 0; }
.sc-tile-label { font-size: 0.75rem; color: var(--bs-secondary-color); }
.sc-tile-value { font-size: 1.35rem; font-weight: 600; line-height: 1.2; }
.sc-tile-note, .sc-reasons { font-size: 0.75rem; color: var(--bs-secondary-color); overflow-wrap: anywhere; }
.sc-days-list li { overflow-wrap: anywhere; }
.sc-rows { display: flex; flex-direction: column; gap: 0.75rem; }
.sc-row { border: 1px solid var(--bs-border-color); border-radius: 0.5rem; padding: 0.75rem; background: var(--bs-body-bg); min-width: 0; }
.sc-meta { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; font-size: 0.8rem; color: var(--bs-secondary-color); margin-bottom: 0.5rem; }
.sc-session { overflow-wrap: anywhere; }
.sc-status { font-weight: 600; color: var(--bs-body-color); }
.sc-status.is-failed { color: var(--bs-danger-text-emphasis); }
.sc-body { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
.sc-col { min-width: 0; }
.sc-label { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.03em; color: var(--bs-secondary-color); margin-bottom: 0.15rem; }
.sc-chip { display: inline-block; font-size: 0.68rem; text-transform: none; letter-spacing: 0; border: 1px solid var(--bs-border-color); border-radius: 0.6rem; padding: 0 0.4rem; margin-left: 0.25rem; color: var(--bs-body-color); }
.sc-text { margin: 0 0 0.35rem; overflow-wrap: anywhere; }
.sc-headline { font-weight: 600; }
.sc-sub { margin: 0 0 0.35rem; font-size: 0.85rem; }
.sc-list { margin: 0 0 0.35rem; padding-left: 1.1rem; font-size: 0.88rem; }
.sc-list li { overflow-wrap: anywhere; }
.sc-ask-what { display: block; font-weight: 600; }
.sc-quote { display: block; color: var(--bs-secondary-color); font-style: italic; overflow-wrap: anywhere; }
.sc-ask-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 0.5rem; margin-top: 0.25rem; }
.sc-ask-meta .sc-chip { margin-left: 0; }
.sc-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin-top: 0.5rem; }
.sc-debug { margin-top: 0.6rem; border-top: 1px solid var(--bs-border-color); padding-top: 0.6rem; }
.sc-pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 18rem; overflow: auto; font-size: 0.78rem; background: var(--bs-tertiary-bg); border: 1px solid var(--bs-border-color); border-radius: 0.35rem; padding: 0.5rem; margin: 0 0 0.5rem; }
@media (max-width: 767.98px) {
  .sc-body { grid-template-columns: 1fr; }
}
@media (pointer: coarse) {
  .btn, .form-select { min-height: 44px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; }
  .btn-group-sm > .btn { min-width: 44px; }
}
</style>
