<template>
  <div :id="id" class="td" :aria-busy="entry?.status === 'loading' ? 'true' : null" data-testid="tool-detail" :data-state="state" data-no-step>
    <!-- AskUserQuestion with an answered view: the shared renderer, no fetch -->
    <PortfolioAnsweredQuestions v-if="answeredView" :view="answeredView" />
    <template v-else>
      <div v-if="state === 'loading' && !data" class="td-skel" role="status" data-testid="tool-detail-loading"><span class="td-sr">Loading tool call…</span><i /><i /><i /></div>
      <p v-else-if="state === 'not_found'" class="td-note" data-testid="tool-detail-not-found">This call is not in this history any more.</p>
      <div v-else-if="state === 'error' && !data" class="td-err" role="alert" data-testid="tool-detail-error">
        <p>Couldn’t load this tool call: {{ entry.error }}</p>
        <button type="button" class="td-btn" data-testid="tool-detail-retry" @click="$emit('retry')">{{ entry.retryAfter ? `Retry (server asked to wait ${entry.retryAfter} s)` : 'Retry' }}</button>
      </div>
      <template v-else-if="data">
        <p class="td-head" data-testid="tool-detail-head">
          <b><span aria-hidden="true">{{ info.glyph }}</span> {{ info.label }}</b>
          <span v-if="duration">{{ duration }}</span>
          <span v-if="perm" data-testid="tool-detail-perm">{{ perm }}</span>
          <span v-if="data.subagent" data-testid="tool-detail-subagent">Subagent call</span>
          <span v-if="data.scan_truncated" class="td-warn">History too long to follow this call to its end</span>
        </p>
        <p v-if="data.permission?.message && data.permission_granted !== true" class="td-note" data-testid="tool-detail-perm-msg">{{ data.permission.message }}<template v-if="data.permission.decision_reason"> · {{ data.permission.decision_reason }}</template></p>
        <p v-if="state === 'error'" class="td-note td-warn" role="status">Could not refresh: {{ entry.error }} <button type="button" class="td-link" @click="$emit('retry')">Retry</button></p>

        <!-- input -->
        <section v-if="kind === 'bash'" class="td-sec" aria-label="Command">
          <pre class="td-pre" tabindex="0" role="region" aria-label="Command"><code>{{ asText(input.command) }}</code></pre>
          <p v-if="input.description" class="td-desc">{{ input.description }}</p>
        </section>
        <section v-else-if="kind === 'diff'" class="td-sec" aria-label="Change"><ToolDetailDiff :diff="diff" /></section>
        <section v-else-if="kind === 'question'" class="td-sec" aria-label="Questions">
          <p v-for="(q, i) in input.questions || []" :key="i" class="td-kv"><b>{{ q.header || 'Question' }}</b> {{ q.question }}</p>
        </section>
        <section v-else class="td-sec" aria-label="Input">
          <p v-if="kind === 'read'" class="td-kv"><b>Path</b> {{ input.file_path }}<template v-if="input.offset || input.limit"> (lines {{ input.offset || 1 }}–{{ (input.offset || 1) + (input.limit || 0) }})</template></p>
          <p v-else-if="kind === 'web' && input.url" class="td-kv"><b>URL</b> <a v-if="url" :href="url" target="_blank" rel="noopener noreferrer">{{ url }}</a><span v-else class="td-val">{{ asText(input.url) }}</span></p>
          <template v-for="(r, i) in rows" :key="i">
            <p v-if="r.kind === 'text'" class="td-kv"><b v-if="r.key">{{ r.key }}</b> <span class="td-val">{{ cap(`i${i}`, r.value) }}</span>
              <button v-if="r.value.length > VALUE_MAX_CHARS" type="button" class="td-link" :aria-expanded="open[`i${i}`] ? 'true' : 'false'" @click="open[`i${i}`] = !open[`i${i}`]">{{ open[`i${i}`] ? 'Show less' : 'Show more' }}</button></p>
            <div v-else class="td-kv"><b v-if="r.key">{{ r.key }}</b><pre class="td-pre td-small" tabindex="0" role="region" :aria-label="r.key || 'Value'"><code>{{ cap(`i${i}`, r.value) }}</code></pre></div>
          </template>
        </section>
        <p v-if="data.input_truncated?.length" class="td-note" data-testid="tool-detail-input-truncated">Input shortened ({{ data.input_truncated.join(', ') }}). Open the session at this call for all of it.</p>

        <!-- result -->
        <section v-if="kind !== 'question'" class="td-sec" aria-label="Result">
          <p v-if="data.is_error" class="td-errline" data-testid="tool-detail-error-line"><span aria-hidden="true">✗</span> {{ data.error || 'The call failed.' }}</p>
          <ToolDetailResult v-if="showResult" :result="data.result" @open-session="$emit('open-session')" />
        </section>
        <section v-else class="td-sec" aria-label="Answer"><p class="td-note">The answer is not recorded for this call.</p></section>
        <p class="td-foot"><button type="button" class="td-link" data-testid="tool-detail-open" @click="$emit('open-session')">Open in session at this call</button></p>
      </template>
    </template>
  </div>
</template>

<script setup>
import { computed, reactive } from 'vue'
import PortfolioAnsweredQuestions from '../PortfolioAnsweredQuestions.vue'
import ToolDetailDiff from './ToolDetailDiff.vue'
import ToolDetailResult from './ToolDetailResult.vue'
import { asText, diffFor, durationText, inputRows, permissionText, statusInfo, viewFor, VALUE_MAX_CHARS } from '@/utils/portfolioToolDetail'
import { safeHttpUrl } from '@/utils/portfolioTurns'

// Issue #2563: the expanded view of one tool call. Pure view over a portfolioToolCalls store entry (+ the answered view of an
// AskUserQuestion call, built from the turn's own data). Text only, never markdown or HTML; links only for http(s).
const props = defineProps({
  id: { type: String, default: null },
  call: { type: Object, required: true },
  entry: { type: Object, default: null },
  answeredView: { type: Object, default: null },
})
defineEmits(['retry', 'open-session'])
const open = reactive({})
const state = computed(() => props.entry?.status || 'loading')
const data = computed(() => props.entry?.data || null)
const name = computed(() => data.value?.name || props.call?.name)
const kind = computed(() => viewFor(name.value))
const input = computed(() => (data.value?.input && typeof data.value.input === 'object' ? data.value.input : {}))
const info = computed(() => statusInfo(data.value?.status))
const duration = computed(() => (data.value?.status === 'completed' || data.value?.status === 'failed' ? durationText(data.value.started_at, data.value.completed_at) : ''))
const perm = computed(() => permissionText(data.value))
const diff = computed(() => diffFor(name.value, input.value))
const url = computed(() => safeHttpUrl(input.value.url))
const HIDDEN = {
  bash: ['command', 'description', 'timeout'], read: ['file_path', 'offset', 'limit'], web: ['url'], question: [], diff: [], search: [], agent: [], generic: [],
}
const rows = computed(() => inputRows(input.value).filter((r) => !(HIDDEN[kind.value] || []).includes(r.key)))
const showResult = computed(() => {
  const d = data.value
  const blocks = d?.result?.blocks || []
  return !(d?.is_error && d.error && blocks.length === 1 && blocks[0].text === d.error)
})
const cap = (key, v) => (open[key] || v.length <= VALUE_MAX_CHARS ? v : `${v.slice(0, VALUE_MAX_CHARS)}…`)
</script>

<style scoped>
.td { margin: 6px 0 4px; padding: 8px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); min-width: 0; font-size: 12.5px; white-space: normal; cursor: auto; }
.td-head { display: flex; flex-wrap: wrap; gap: 2px 12px; margin: 0 0 6px; color: var(--pf-muted); }
.td-head b { color: var(--pf-text); }
.td-warn { color: var(--pf-text); }
.td-sec { margin-top: 6px; min-width: 0; }
.td-kv { margin: 3px 0; overflow-wrap: anywhere; }
.td-kv b { margin-right: 6px; color: var(--pf-muted); font-weight: 600; }
.td-val { white-space: pre-wrap; }
.td-desc, .td-note { margin: 4px 0; color: var(--pf-muted); overflow-wrap: anywhere; }
.td-pre { margin: 4px 0; max-height: 220px; overflow: auto; max-width: 100%; padding: 6px 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font-size: 12px; white-space: pre; tab-size: 2; }
.td-small { max-height: 140px; }
.td-errline { margin: 4px 0; padding: 4px 8px; border-left: 3px solid var(--pf-st-error); color: var(--pf-text); overflow-wrap: anywhere; }
.td-err { padding: 4px 0; }
.td-btn { min-height: 34px; padding: 0 12px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); cursor: pointer; }
.td-link { padding: 0; border: 0; background: none; color: var(--pf-accent); text-decoration: underline; font-size: 12.5px; cursor: pointer; }
.td-foot { margin: 8px 0 0; }
.td-skel i { display: block; height: 12px; margin: 6px 0; border-radius: 4px; background: linear-gradient(90deg, var(--pf-panel), var(--pf-line), var(--pf-panel)); background-size: 200% 100%; }
.td-skel i:nth-child(2) { width: 80%; }
.td-skel i:nth-child(3) { width: 55%; }
@media (prefers-reduced-motion: no-preference) { .td-skel i { animation: td-sk 1.4s linear infinite; } @keyframes td-sk { to { background-position: -200% 0; } } }
.td-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
a { color: var(--pf-accent); overflow-wrap: anywhere; }
@media (pointer: coarse) { .td-link, .td-btn { min-height: 44px; } }
</style>
