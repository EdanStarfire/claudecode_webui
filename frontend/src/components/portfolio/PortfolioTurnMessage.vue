<template>
  <section class="pf-msg" aria-labelledby="pf-msg-h" data-testid="turn-message">
    <div class="pf-msg-head">
      <h4 id="pf-msg-h">{{ title }}</h4>
      <CopyIconButton v-if="text.trim()" :key="`c${turn.number}`" class="pf-copy" :label="markdown || turn.status === 'continued' ? 'Copy final message' : 'Copy latest message'" :get-text="() => text" :partial="!!finalMessage?.truncated" data-testid="turn-message-copy" />
    </div>
    <div v-if="banner" class="pf-banner" role="alert" :data-kind="banner.kind" data-testid="turn-banner"><b>{{ banner.lead }}</b> {{ banner.text }}</div>
    <template v-if="markdown">
      <div v-if="text" class="pf-md" :class="{ 'pf-spaced': banner }" data-testid="turn-markdown">
        <MarkdownView :content="text" />
      </div>
      <p v-if="finalMessage?.truncated" class="pf-trunc">Shown up to {{ finalMessage.text.length.toLocaleString() }} of {{ finalMessage.total_chars.toLocaleString() }} characters. Open the session at this turn for the full text.</p>
      <p v-if="resultNote" class="pf-note" :class="{ 'pf-spaced': text || banner }" data-testid="turn-result-note">{{ resultNote }}</p>
      <StructuredOutputBlock v-if="structured && (job || !text)" class="pf-spaced" :value="structured" />
      <p v-else-if="!text && !banner && !resultNote" class="pf-empty">No message in this turn.</p>
    </template>
    <template v-else>
      <p v-if="counts" class="pf-counts" data-testid="turn-counts">{{ counts }}</p>
      <template v-if="text">
        <p class="pf-raw" data-testid="turn-latest-text">{{ shown }}</p>
        <button v-if="snip.truncated" type="button" class="pf-more" :aria-expanded="more ? 'true' : 'false'" data-testid="turn-show-more" @click="more = !more">{{ more ? 'Show less' : 'Show more' }}</button>
      </template>
      <p v-else class="pf-empty">{{ emptyText }}</p>
    </template>
  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import CopyIconButton from '@/components/common/CopyIconButton.vue'
import MarkdownView from '@/components/common/MarkdownView.vue'
import StructuredOutputBlock from '@/components/tools/StructuredOutputBlock.vue'
import { countsLine, formatClock, interruptedBy, messageTitle, rendersMarkdown, snippet300 } from '@/utils/portfolioTurns'

// Issue #2460: the deterministic message block. Finished turns: the final message as sanitised markdown.
// Everything else: the last real assistant text verbatim, capped at 300 characters (Show more) + a counts line
// from the stored records. No generated summaries.
// Issue #2618: `expand` (a search hit lies in this message) shows the whole preview text, once per value change.
// Issue #2740: `job` is the summarizer job of this turn (null for ordinary sessions, which stay as they were): its failure
// reason and result status are told here, and the structured result is shown next to the text, not only instead of it.
const props = defineProps({ turn: { type: Object, required: true }, job: { type: Object, default: null }, nowMs: { type: Number, default: 0 }, expand: { type: Number, default: 0 } })
const more = ref(props.expand > 0)
watch(() => [props.turn.number, props.turn.status], () => { more.value = !!props.expand })
watch(() => props.expand, (n) => { if (n) more.value = true })

const finalMessage = computed(() => props.turn.final_message)
const text = computed(() => (typeof finalMessage.value?.text === 'string' ? finalMessage.value.text : ''))
// Issue #2722: a turn whose final message is empty shows its stored structured result instead
const structured = computed(() => props.turn.structured_output?.value ?? null)
const markdown = computed(() => rendersMarkdown(props.turn))
const title = computed(() => messageTitle(props.turn))
const snip = computed(() => snippet300(text.value))
const shown = computed(() => (more.value ? text.value : snip.value.text))
const counts = computed(() => countsLine(props.turn, props.nowMs))
const emptyText = computed(() => {
  return 'The assistant has not written any text yet.'
})
const jobErrors = computed(() => (props.job?.errors || []).filter((e) => typeof e === 'string' && e))
// a result too large for the turn, or one the job did not return (missing / invalid)
const resultNote = computed(() => {
  if (!props.job) return ''
  if (props.turn.structured_output?.truncated) return 'The structured result is too large to show in the turn. Open the session at this turn to read it.'
  if (structured.value != null) return props.job.structured_output_status === 'invalid' ? 'The structured result is invalid.' : ''
  if (props.job.structured_output_status === 'invalid') return 'The job ended with an invalid structured result.'
  if (props.job.structured_output_status === 'missing') return 'The job returned no structured result.'
  return ''
})
const banner = computed(() => {
  const t = props.turn
  if (props.job && (props.job.status === 'error' || t.status === 'error') && jobErrors.value.length) return { kind: 'error', lead: 'Error:', text: jobErrors.value.join('\n') }
  if (t.status === 'error') return { kind: 'error', lead: 'Error:', text: t.headline?.rule === 'error' ? t.headline.text : 'The turn ended with an error.' }
  if (t.status === 'interrupted') {
    const restart = interruptedBy(t) === 'restart'
    const at = formatClock(t.ended_at)
    return { kind: 'interrupted', lead: restart ? 'Interrupted: the process restarted' : 'Interrupted by user', text: `${at ? `at ${at}. ` : ''}This turn did not finish.` }
  }
  return null
})
</script>

<style scoped>
h4 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-msg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; margin-bottom: 6px; }
.pf-copy { margin-left: auto; }
.pf-banner { padding: 8px 12px; border: 2px solid var(--pf-st-error); border-radius: 8px; background: color-mix(in srgb, var(--pf-st-error) 10%, var(--pf-card)); margin-bottom: 8px; overflow-wrap: anywhere; }
.pf-banner::before { content: '! '; font-weight: 700; color: var(--pf-st-error); }
.pf-banner { white-space: pre-wrap; }
.pf-note { margin: 6px 0 0; padding: 8px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); overflow-wrap: anywhere; }
.pf-banner b { color: var(--pf-text); }
.pf-counts { margin: 0 0 4px; font-size: 12px; color: var(--pf-muted); }
.pf-raw { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font: inherit; }
.pf-more { background: transparent; border: 0; padding: 2px 0; min-height: 28px; color: var(--pf-accent); text-decoration: underline; font-size: 12.5px; cursor: pointer; }
.pf-empty, .pf-trunc { padding: 8px 10px; border: 1px dashed var(--pf-line); border-radius: 6px; color: var(--pf-muted); background: var(--pf-panel); margin: 6px 0 0; }
.pf-md { overflow-wrap: anywhere; min-width: 0; }
.pf-md :deep(> div > *:first-child), .pf-md :deep(*:first-child) { margin-top: 0; }
.pf-md :deep(h1), .pf-md :deep(h2), .pf-md :deep(h3) { margin: 14px 0 6px; line-height: 1.3; }
.pf-md :deep(h1) { font-size: 18px; }
.pf-md :deep(h2) { font-size: 16px; }
.pf-md :deep(h3) { font-size: 14.5px; }
.pf-md :deep(p) { margin: 6px 0; }
.pf-md :deep(ul), .pf-md :deep(ol) { margin: 6px 0; padding-left: 22px; }
.pf-md :deep(code) { padding: 1px 5px; border-radius: 4px; background: var(--pf-panel); border: 1px solid var(--pf-line); font-size: 0.92em; color: var(--pf-text); }
.pf-md :deep(pre) { margin: 8px 0; padding: 10px 12px; overflow: auto; border-radius: 6px; background: var(--pf-panel); border: 1px solid var(--pf-line); font-size: 12.5px; max-width: 100%; }
.pf-md :deep(pre code) { padding: 0; border: 0; background: transparent; }
.pf-md :deep(blockquote) { margin: 8px 0; padding: 2px 12px; border-left: 4px solid var(--pf-accent); color: var(--pf-muted); }
.pf-md :deep(a) { color: var(--pf-accent); }
.pf-md :deep(table) { border-collapse: collapse; font-size: 13px; display: block; overflow: auto; max-width: 100%; }
.pf-md :deep(th), .pf-md :deep(td) { border: 1px solid var(--pf-line); padding: 4px 8px; text-align: left; vertical-align: top; }
.pf-md :deep(th) { background: var(--pf-panel); }
.pf-md :deep(img) { max-width: 100%; height: auto; }
.pf-spaced { margin-top: 8px; }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-more { min-height: 44px; }
}
</style>
