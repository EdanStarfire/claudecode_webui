<template>
  <section class="sj" :class="{ 'sj-turn': turnView }" data-testid="summarizer-job" :aria-labelledby="`sj-h-${sessionId}`">
    <header class="sj-head">
      <h3 :id="`sj-h-${sessionId}`" class="sj-title">Summarizer job</h3>
      <span v-if="!stale" class="sj-status" :class="`sj-${status}`" data-testid="summarizer-job-status">{{ statusLabel }}</span>
      <span class="sj-system" title="System session: read-only apart from start, stop, reset and restart">System · read-only</span>
    </header>

    <p v-if="stale" class="sj-note" data-testid="summarizer-job-stale">The session now holds a newer job, so this turn's job details are no longer available.</p>
    <p v-else-if="entry?.state === 'loading' && !job" class="sj-note" role="status">Loading the job…</p>
    <p v-else-if="entry?.state === 'error' && !job" class="sj-note sj-bad" role="status">{{ entry.error }}</p>
    <p v-else-if="!job" class="sj-note" data-testid="summarizer-job-empty">No job yet. A job appears here once a message has been sent to this session.</p>

    <template v-else>
      <p v-if="entry?.state === 'error'" class="sj-note sj-bad" role="status" data-testid="summarizer-job-load-error">{{ entry.error }}</p>
      <dl class="sj-stats" data-testid="summarizer-job-stats">
        <div><dt>Time</dt><dd data-testid="sj-time">{{ timeText }}</dd></div>
        <div><dt>Tokens</dt><dd data-testid="sj-tokens">{{ tokensText }}</dd></div>
        <div><dt>Cost</dt><dd data-testid="sj-cost">{{ costText }}</dd></div>
        <div v-if="job.model"><dt>Model</dt><dd>{{ job.model }}</dd></div>
        <div v-if="job.structured_output_status"><dt>Result</dt><dd>{{ job.structured_output_status }}</dd></div>
      </dl>

      <div v-if="!turnView && job.errors?.length" class="sj-errors" data-testid="summarizer-job-errors">
        <p class="sj-label">Errors</p>
        <ul><li v-for="(e, i) in job.errors" :key="i">{{ e }}</li></ul>
      </div>

      <details v-if="hasMeta" class="sj-block">
        <summary>Message metadata</summary>
        <pre class="sj-pre" data-testid="summarizer-job-meta">{{ pretty(job.message.metadata) }}</pre>
      </details>
    </template>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useSummarizerStore } from '@/stores/summarizer'
import { formatCost, formatTokens } from '@/utils/analytics'

// Issue #2723: the debug view of one summarizer session: the exact message submitted, the structured result, errors,
// tokens and time of its latest job (each job resets the session first, so only the latest one is there).
// Every value is rendered as plain text.
// Issue #2740: the message and the result are shown once, by the turn (Queued, Final message) or the message list. The
// card keeps what only it knows. `turnView` (turn panel) also leaves the errors to Final message; `messageId` is the
// message of the displayed turn: a different current job (the next job resets the session) is never shown under it.
const props = defineProps({
  sessionId: { type: String, required: true },
  turnView: { type: Boolean, default: false },
  messageId: { type: String, default: '' },
})

const sessionStore = useSessionStore()
const store = useSummarizerStore()
const entry = computed(() => store.jobs.get(props.sessionId) || null)
const current = computed(() => entry.value?.data?.job || null)
const stale = computed(() => !!current.value && !store.jobFor(props.sessionId, props.messageId))
const job = computed(() => (stale.value ? null : current.value))
const session = computed(() => sessionStore.getSession(props.sessionId))

const status = computed(() => {
  if (!job.value) return 'none'
  return entry.value?.data?.is_processing && job.value.status !== 'error' ? 'running' : job.value.status
})
const statusLabel = computed(() => ({ none: 'No job', running: 'Running', done: 'Done', error: 'Failed' })[status.value] || status.value)

const timeText = computed(() => {
  const s = job.value?.duration_s
  if (typeof s !== 'number') return job.value?.status === 'running' ? 'running' : '—'
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`
})
const tokensText = computed(() => {
  const u = job.value?.usage
  if (!u) return '—'
  return `${formatTokens(u.input_tokens)} in · ${formatTokens(u.output_tokens)} out · ${formatTokens(u.cache_read_tokens)} cache read · ${formatTokens(u.cache_write_tokens)} cache write`
})
const costText = computed(() => formatCost(job.value?.cost_usd))
const hasMeta = computed(() => job.value && Object.keys(job.value.message?.metadata || {}).length > 0)
const pretty = (v) => JSON.stringify(v, null, 2)

let timer = null
function refresh() {
  clearTimeout(timer)
  timer = setTimeout(() => store.loadJob(props.sessionId), 300)
}
onMounted(() => store.loadJob(props.sessionId))
onBeforeUnmount(() => clearTimeout(timer))
watch(() => props.sessionId, () => store.loadJob(props.sessionId))
// a new job (reset + message), a result or an error changes one of these
watch(
  () => [session.value?.state, session.value?.is_processing, session.value?.finished_turn_count, session.value?.latest_message_time],
  refresh,
)
</script>

<style scoped>
.sj {
  margin: 10px 12px;
  padding: 10px 12px;
  border: 1px solid var(--bs-border-color);
  border-radius: 8px;
  background: var(--bs-tertiary-bg);
  color: var(--bs-body-color);
  font-size: 13px;
  min-width: 0;
}
.sj-turn { margin: 12px 0 0; }
.sj-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 6px; }
.sj-title { margin: 0; font-size: 13px; font-weight: 700; }
.sj-status, .sj-system {
  padding: 0 7px;
  border: 1px solid var(--bs-border-color);
  border-radius: 9px;
  font-size: 11px;
  line-height: 17px;
  white-space: nowrap;
}
.sj-system { color: var(--bs-secondary-color); }
.sj-running { border-color: var(--bs-primary); color: var(--bs-primary); }
.sj-done { border-color: var(--bs-success); color: var(--bs-success-text-emphasis, var(--bs-success)); }
.sj-error { border-color: var(--bs-danger); color: var(--bs-danger-text-emphasis, var(--bs-danger)); font-weight: 700; }
.sj-note { margin: 4px 0 0; color: var(--bs-secondary-color); }
.sj-bad { color: var(--bs-danger-text-emphasis, var(--bs-danger)); }
.sj-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 6px 14px; margin: 6px 0; }
.sj-stats div { min-width: 0; }
.sj-stats dt { font-size: 11px; font-weight: 600; color: var(--bs-secondary-color); text-transform: uppercase; letter-spacing: 0.04em; }
.sj-stats dd { margin: 0; overflow-wrap: anywhere; }
.sj-errors { margin: 6px 0; padding: 6px 8px; border-left: 3px solid var(--bs-danger); background: var(--bs-body-bg); }
.sj-errors ul { margin: 0; padding-left: 18px; overflow-wrap: anywhere; }
.sj-label { margin: 0 0 2px; font-weight: 700; }
.sj-block { margin-top: 6px; }
.sj-block summary { cursor: pointer; font-weight: 600; min-height: 24px; }
.sj-pre {
  margin: 4px 0 0;
  padding: 8px;
  max-height: 260px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  background: var(--bs-body-bg);
  color: var(--bs-body-color);
  font-family: var(--bs-font-monospace, monospace);
  font-size: 12px;
}
@media (pointer: coarse) {
  .sj-block summary { min-height: 44px; display: flex; align-items: center; }
}
</style>
