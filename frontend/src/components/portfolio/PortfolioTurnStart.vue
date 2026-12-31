<template>
  <section v-if="sm" class="pf-start" :class="{ 'pf-start-waiting': waiting }" :aria-label="`Question, ${label}`" :data-source="source" data-testid="turn-start">
    <div class="pf-start-head">
      <h4 data-testid="turn-start-label">{{ label }}</h4>
      <span v-if="meta" class="pf-start-meta" data-testid="turn-start-meta">{{ meta }}</span>
      <button v-if="canToggle" type="button" class="pf-more" :aria-expanded="expanded ? 'true' : 'false'" data-testid="turn-start-more" @click="expanded = !expanded">{{ expanded ? 'Show less' : 'Show more' }}</button>
      <CopyIconButton v-if="body.trim()" :key="`c${turn.number}:${sm.message_id}`" class="pf-copy" label="Copy starting message" :get-text="() => body" :partial="!!sm.truncated" data-testid="turn-start-copy" />
    </div>
    <p v-if="shown.context" class="pf-start-context" data-testid="turn-start-context">{{ shown.context }}</p>
    <div ref="bodyEl" class="pf-start-body" :class="{ 'pf-clamped': clamped }" data-testid="turn-start-body">
      <p v-if="shown.plain && body" class="pf-start-plain" data-testid="turn-start-plain">{{ body }}</p>
      <div v-else-if="body" class="pf-md" data-testid="turn-start-markdown"><MarkdownView :content="body" /></div>
      <p v-else class="pf-start-empty" data-testid="turn-start-empty">{{ attachments.length ? 'Attachment only, no text.' : 'No text in this message.' }}</p>
    </div>
    <p v-if="sm.truncated" class="pf-start-trunc" data-testid="turn-start-trunc">Shown up to {{ sm.text.length.toLocaleString() }} of {{ sm.total_chars.toLocaleString() }} characters.</p>
    <details v-if="shown.received" class="pf-start-fold" data-testid="turn-start-fold">
      <summary>What the agent received</summary>
      <pre class="pf-start-received">{{ shown.received }}</pre>
    </details>
    <ul v-if="attachments.length" class="pf-start-att" aria-label="Attachments" data-testid="turn-start-attachments">
      <li v-for="(a, i) in attachments" :key="i" :title="a.type || ''"><span aria-hidden="true">{{ a.is_image ? '▣' : '▤' }}</span> {{ a.name }}<span v-if="a.type" class="pf-start-type"> ({{ a.type }})</span></li>
      <li v-if="extraAttachments > 0" class="pf-start-type">+{{ extraAttachments }} more</li>
    </ul>
  </section>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CopyIconButton from '@/components/common/CopyIconButton.vue'
import MarkdownView from '@/components/common/MarkdownView.vue'
import { formatClock, startLabel, startText, waitsElsewhere } from '@/utils/portfolioTurns'
import { parseInstruction } from '@/utils/relayInstruction'

// Issue #2511: the question block, the turn's starting message above the response. Text is sanitised markdown (the
// session view's renderer) or, for Slack envelopes, plain pre-wrapped text; collapsed beyond a few lines (CSS clamp,
// fewer lines on a phone, one line while the turn waits on the owner) with Show more, expanded in place. No focus capture.
// Issue #2618: `expand` (a search hit lies in this message) opens it in full, once per value change.
const props = defineProps({ turn: { type: Object, required: true }, expand: { type: Number, default: 0 } })
const bodyEl = ref(null)
const expanded = ref(props.expand > 0)
const overflowing = ref(false)
const noLayout = ref(true)

const sm = computed(() => (props.turn.starting_message && typeof props.turn.starting_message === 'object' ? props.turn.starting_message : null))
const label = computed(() => startLabel(props.turn))
const source = computed(() => (sm.value?.slack ? 'slack' : sm.value?.source || 'user'))
const waiting = computed(() => props.turn.status === 'waiting_on_you' && !waitsElsewhere(props.turn))
const shown = computed(() => startText(sm.value, parseInstruction))
const body = computed(() => shown.value.text)
const attachments = computed(() => (Array.isArray(sm.value?.attachments) ? sm.value.attachments : []))
const extraAttachments = computed(() => Math.max(0, (sm.value?.attachments_count || 0) - attachments.value.length))
const meta = computed(() => {
  const parts = []
  const at = formatClock(sm.value?.timestamp ?? props.turn.started_at)
  if (at) parts.push(at)
  if (sm.value?.comm_type) parts.push(sm.value.comm_type)
  return parts.join(' · ')
})
// The clamp is always applied until expanded, so the overflow can be measured; a size heuristic only stands in
// where there is no layout (jsdom, or before the first measurement).
const long = computed(() => body.value.length > 280 || body.value.split('\n').length > 4)
const canToggle = computed(() => !!body.value && (overflowing.value || (noLayout.value && long.value)))
const clamped = computed(() => !expanded.value)

function measure() {
  const el = bodyEl.value
  if (!el || expanded.value) return
  noLayout.value = el.clientHeight === 0
  if (!noLayout.value) overflowing.value = el.scrollHeight > el.clientHeight + 1
}
let ro = null
onMounted(() => {
  nextTick(measure)
  if (typeof ResizeObserver !== 'undefined' && bodyEl.value) { ro = new ResizeObserver(measure); ro.observe(bodyEl.value) }
})
onBeforeUnmount(() => { ro?.disconnect() })
// stepping to another turn never keeps the previous expansion or text
watch(() => props.expand, (n) => { if (n) expanded.value = true })
watch(() => [props.turn.number, sm.value?.message_id], () => { expanded.value = !!props.expand; overflowing.value = false; noLayout.value = true; nextTick(measure) })
</script>

<style scoped>
.pf-start { margin: 0 0 12px; padding: 8px 12px 8px 10px; border: 1px solid var(--pf-line); border-left: 4px solid var(--pf-accent); border-radius: 8px; background: var(--pf-panel); min-width: 0; }
.pf-start-head { display: flex; align-items: center; min-height: 28px; gap: 8px; flex-wrap: wrap; margin-bottom: 4px; }
h4 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-text); overflow-wrap: anywhere; }
.pf-start-meta { font-size: 12px; color: var(--pf-muted); }
.pf-start-body { min-width: 0; overflow-wrap: anywhere; }
.pf-clamped { max-height: 6.6em; overflow: hidden; }
.pf-start-context { margin: 0 0 4px; font-size: 12.5px; color: var(--pf-muted); overflow-wrap: anywhere; }
.pf-start-plain { white-space: pre-wrap; margin: 0; font: inherit; }
.pf-start-empty { margin: 0; color: var(--pf-muted); font-style: italic; }
.pf-start-trunc { margin: 4px 0 0; font-size: 12px; color: var(--pf-muted); }
.pf-md :deep(*:first-child) { margin-top: 0; }
.pf-md :deep(*:last-child) { margin-bottom: 0; }
.pf-md :deep(p) { margin: 4px 0; }
.pf-md :deep(pre) { margin: 6px 0; padding: 8px 10px; overflow: auto; border-radius: 6px; background: var(--pf-card); border: 1px solid var(--pf-line); font-size: 12.5px; max-width: 100%; }
.pf-md :deep(code) { font-size: 0.92em; }
.pf-md :deep(ul), .pf-md :deep(ol) { margin: 4px 0; padding-left: 22px; }
.pf-md :deep(img) { max-width: 100%; height: auto; }
.pf-md :deep(a) { color: var(--pf-accent); }
.pf-copy { margin-left: auto; }
.pf-more + .pf-copy { margin-left: 0; }
.pf-more { margin-left: auto; background: transparent; border: 0; padding: 0; min-height: 24px; color: var(--pf-accent); text-decoration: underline; font-size: 12.5px; cursor: pointer; }
.pf-start-fold { margin-top: 4px; font-size: 12.5px; }
.pf-start-fold summary { cursor: pointer; color: var(--pf-muted); }
.pf-start-received { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow: auto; margin: 4px 0 0; padding: 6px 8px; background: var(--pf-card); border: 1px solid var(--pf-line); border-radius: 6px; font-size: 12px; }
.pf-start-att { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 8px; font-size: 12.5px; }
.pf-start-att li { padding: 1px 6px; border: 1px solid var(--pf-line); border-radius: 10px; background: var(--pf-card); overflow-wrap: anywhere; }
.pf-start-type { color: var(--pf-muted); }
@media (max-width: 600px) {
  .pf-start { margin-bottom: 8px; padding: 6px 10px 6px 8px; }
  .pf-clamped { max-height: 4.4em; }
  .pf-start-waiting .pf-clamped { max-height: 1.5em; }
}
@media (pointer: coarse) {
  .pf-more { min-height: 44px; }
  .pf-start-fold summary { min-height: 44px; display: flex; align-items: center; }
}
</style>
