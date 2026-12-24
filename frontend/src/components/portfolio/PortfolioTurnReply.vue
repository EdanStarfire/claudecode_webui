<template>
  <div class="pf-dock" data-testid="turn-reply" data-no-step :data-mode="mode">
    <template v-if="!state.enabled">
      <button ref="barEl" type="button" class="pf-bar" disabled aria-describedby="pf-reply-why" data-testid="turn-reply-bar">
        <span class="pf-txt" id="pf-reply-why">{{ state.text }}</span>
      </button>
      <button v-if="state.openSession" type="button" class="pf-open" data-testid="turn-reply-open" @click="$emit('open-session')">{{ OPEN_SESSION_LABEL }}</button>
    </template>
    <button
      v-else-if="!expanded"
      ref="barEl"
      type="button"
      class="pf-bar"
      aria-expanded="false"
      aria-controls="pf-reply-form"
      data-testid="turn-reply-bar"
      @click="$emit('expand')"
    >
      <span aria-hidden="true">✎</span>
      <span v-if="hasDraft" class="pf-draft" data-testid="turn-reply-draft">Draft</span>
      <span class="pf-txt">{{ hasDraft ? draftPreview : placeholder }}</span>
    </button>
    <form v-else id="pf-reply-form" class="pf-row" data-testid="turn-reply-form" :aria-busy="sending ? 'true' : null" @submit.prevent="submit">
      <label class="pf-sr" for="pf-reply-ta">{{ placeholder }}</label>
      <textarea
        id="pf-reply-ta"
        ref="taEl"
        rows="1"
        :value="draft"
        :placeholder="placeholder"
        :readonly="sending"
        :aria-describedby="describedBy"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        data-testid="turn-reply-input"
        @input="onInput"
        @keydown="onKeydown"
      />
      <button type="submit" class="pf-send" :disabled="sending || !draft.trim()" data-testid="turn-reply-send">{{ sending ? 'Sending…' : state.label }}</button>
      <button type="button" class="pf-x" aria-label="Collapse reply box" title="Collapse (Esc)" data-testid="turn-reply-collapse" @click="$emit('collapse')">×</button>
    </form>
    <p v-if="expanded && state.kind === 'queue'" id="pf-reply-hint" class="pf-note" data-testid="turn-reply-hint">
      {{ hint }}
    </p>
    <p v-if="pending" class="pf-pend" role="status" data-testid="turn-reply-pending" :data-queued="pending.queued ? 'true' : 'false'">
      <span class="pf-pend-dot" aria-hidden="true" />{{ pendingText }}
    </p>
    <p v-if="error" id="pf-reply-err" class="pf-err" role="alert" data-testid="turn-reply-error">{{ error }}</p>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { isSendChord } from '@/utils/portfolioReply'
import { OPEN_SESSION_LABEL } from '@/utils/portfolioTurns'

// Issue #2461 (P12, PR-B): the docked reply bar. Collapsed it is one thin line; expanded it is one row (growing
// textarea up to 120 px, compact Send, ×). Pure view: the controller owns draft / sending / error and the send.
// Ctrl/Cmd+Enter sends; Enter inserts a newline (no keystroke sends by accident). Expanding focuses the textarea,
// collapsing returns focus to the bar.
const props = defineProps({
  name: { type: String, default: '' },
  state: { type: Object, required: true },
  expanded: { type: Boolean, default: false },
  draft: { type: String, default: '' },
  sending: { type: Boolean, default: false },
  error: { type: String, default: '' },
  pending: { type: Object, default: null },
})
const emit = defineEmits(['expand', 'collapse', 'update:draft', 'send', 'open-session'])

const barEl = ref(null)
const taEl = ref(null)
const placeholder = computed(() => `Reply or steer ${props.name || 'session'}`)
// issue #2520: a draft (shared with the session's message box) shows on the collapsed bar
const hasDraft = computed(() => !!props.draft.trim())
const draftPreview = computed(() => props.draft.trim().split('\n')[0])
const mode = computed(() => (!props.state.enabled ? 'disabled' : props.expanded ? 'expanded' : 'collapsed'))
// issue 2510: a sent message waits for the turn it starts (the controller moves the view there, or drops the wait after ~30 s)
const pendingText = computed(() => {
  const p = props.pending
  if (!p) return ''
  const many = p.count > 1
  if (p.queued) return many ? `${p.count} messages queued: this panel moves to the first turn when the session starts it` : 'Message queued: this panel moves to the new turn when the session starts it'
  return many ? `${p.count} messages sent, waiting for the session to start the turn` : 'Message sent, waiting for the session to start the turn'
})
const hint = 'Queued, not sent now: it does not interrupt the session and is delivered after its current work.'
const describedBy = computed(() => [props.state.kind === 'queue' ? 'pf-reply-hint' : null, props.error ? 'pf-reply-err' : null].filter(Boolean).join(' ') || null)

function autosize() {
  const el = taEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 120)}px`
}
function onInput(e) { emit('update:draft', e.target.value); autosize() }
function onKeydown(e) { if (isSendChord(e)) { e.preventDefault(); submit() } }
function submit() { if (!props.sending && props.draft.trim()) emit('send') }

watch(() => props.expanded, async (now, was) => {
  await nextTick()
  if (now) { taEl.value?.focus(); autosize() } else if (was) barEl.value?.focus()
})
watch(() => props.draft, () => nextTick(autosize))
</script>

<style scoped>
.pf-dock { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 6px 14px; border-top: 1px solid var(--pf-line); background: var(--pf-header); }
.pf-bar { flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 10px; text-align: left; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-muted); font-size: 13px; cursor: pointer; }
.pf-bar:hover:not(:disabled) { background: var(--pf-accent-soft); }
.pf-bar:disabled { cursor: default; opacity: 1; }
.pf-draft { flex: none; padding: 1px 6px; border: 1px solid var(--pf-accent); border-radius: 10px; color: var(--pf-accent); font-size: 11.5px; font-weight: 600; }
.pf-txt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-bar:disabled .pf-txt { white-space: normal; }
.pf-open { flex: 0 1 auto; max-width: 48%; line-height: 1.2; text-align: center; min-height: 36px; padding: 0 12px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-accent); font-size: 13px; cursor: pointer; }
.pf-row { flex: 1 1 100%; display: flex; gap: 8px; align-items: flex-start; }
.pf-row textarea { flex: 1; min-width: 0; min-height: 36px; max-height: 120px; resize: none; overflow: auto; padding: 7px 8px; line-height: 20px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font: inherit; font-size: 14px; }
.pf-send { flex: none; min-height: 36px; padding: 0 14px; border: 1px solid var(--pf-accent-btn); border-radius: 6px; background: var(--pf-accent-btn); color: var(--pf-on-accent); font-size: 13px; cursor: pointer; }
.pf-send:disabled { opacity: 0.55; cursor: default; }
.pf-x { flex: none; width: 36px; min-height: 36px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 18px; line-height: 1; cursor: pointer; }
.pf-pend { flex: 1 1 100%; margin: 0; display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--pf-text); }
.pf-pend-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--pf-accent); }
@media (prefers-reduced-motion: no-preference) { .pf-pend-dot { animation: pf-pend-pulse 1.4s ease-in-out infinite; } }
@keyframes pf-pend-pulse { 50% { opacity: 0.35; } }
.pf-note, .pf-err { flex: 1 1 100%; margin: 0; font-size: 12.5px; }
.pf-note { color: var(--pf-muted); }
.pf-err { padding: 5px 8px; border: 1px solid var(--pf-st-error); border-radius: 6px; background: color-mix(in srgb, var(--pf-st-error) 10%, var(--pf-card)); color: var(--pf-text); }
.pf-err::before { content: '! '; font-weight: 700; color: var(--pf-st-error); }
.pf-sr { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 599.98px) { .pf-dock { padding: 6px 10px; } }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-bar, .pf-open, .pf-send, .pf-row textarea { min-height: 44px; }
  .pf-x { width: 44px; min-height: 44px; }
}
</style>
