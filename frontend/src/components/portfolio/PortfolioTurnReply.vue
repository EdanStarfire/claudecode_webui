<template>
  <div class="pf-dock" data-testid="turn-reply" data-no-step :data-mode="mode">
    <p v-if="state.note" class="pf-note" data-testid="turn-reply-waiting-note">{{ state.note }}</p>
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
      <span v-if="hasDraft || nAtt" class="pf-draft" data-testid="turn-reply-draft">Draft</span>
      <span v-if="nAtt" class="pf-draft pf-draft-att" data-testid="turn-reply-att-count"><span aria-hidden="true">📎</span> {{ nAtt }}<span class="pf-sr"> attached</span></span>
      <span class="pf-txt">{{ hasDraft ? draftPreview : nAtt ? `${nAtt} attached` : placeholder }}</span>
    </button>
    <template v-else>
    <PortfolioReplyAttachments v-if="attachments.items.length" :items="attachments.items" :busy="sending || attachments.uploading" @remove="(i) => $emit('remove-attachment', i)" />
    <p class="pf-sr" role="status" aria-live="polite" data-testid="turn-attachment-status">{{ attachStatus }}</p>
    <form id="pf-reply-form" class="pf-row" :class="{ 'pf-two': state.delayed }" data-testid="turn-reply-form" :aria-busy="sending ? 'true' : null" @submit.prevent="submit">
      <label class="pf-sr" for="pf-reply-ta">{{ placeholder }}</label>
      <textarea
        id="pf-reply-ta"
        ref="taEl"
        rows="1"
        :value="draft"
        :placeholder="placeholder"
        :readonly="sending"
        :aria-describedby="describedBy"
        :aria-keyshortcuts="shortcuts"
        data-testid="turn-reply-input"
        @input="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
      />
      <input ref="fileEl" type="file" multiple hidden tabindex="-1" aria-hidden="true" data-testid="turn-attach-input" @change="onPick" />
      <button type="button" class="pf-attach" :disabled="sending || attachments.uploading" aria-label="Attach files" title="Attach files" data-testid="turn-attach" @click="fileEl?.click()">📎</button>
      <button v-if="state.immediate" type="submit" class="pf-send" :disabled="sending || !canSend" data-testid="turn-reply-send">{{ sendLabel }}</button>
      <button
        v-if="state.delayed"
        type="button"
        :class="state.immediate ? 'pf-later' : 'pf-send'"
        :disabled="sending || !canSend"
        :title="`${state.delayedLabel} (${laterKeys})`"
        :aria-keyshortcuts="laterShortcuts"
        data-testid="turn-reply-later"
        @click="submitLater"
      >{{ attachments.uploading ? 'Uploading…' : sending && !state.immediate ? 'Queueing…' : state.delayedLabel }}</button>
      <button type="button" class="pf-x" aria-label="Collapse reply box" title="Collapse (Esc)" data-testid="turn-reply-collapse" @click="$emit('collapse')">×</button>
    </form>
    </template>
    <button
      v-if="queued && queued.count > 0"
      type="button"
      class="pf-queued"
      :title="queuedTitle"
      :aria-label="queuedTitle"
      data-testid="turn-reply-queued"
      :data-paused="queued.paused ? 'true' : 'false'"
      @click="$emit('open-queue')"
    >{{ queued.count }} queued{{ queued.paused ? ' (paused)' : '' }}</button>
    <p v-if="expanded && hint" id="pf-reply-hint" class="pf-note" data-testid="turn-reply-hint">
      {{ hint }}
    </p>
    <p v-if="pending" class="pf-pend" role="status" data-testid="turn-reply-pending" :data-queued="pending.queued ? 'true' : 'false'">
      <span class="pf-pend-dot" aria-hidden="true" />{{ pendingText }}
    </p>
    <p v-if="waiting && !waiting.dismissed" class="pf-pend" role="status" data-testid="turn-reply-waiting" :data-kind="waiting.kind">
      <span class="pf-pend-dot" aria-hidden="true" />{{ waitingText }}
      <button type="button" class="pf-wait-x" aria-label="Dismiss" title="Dismiss (the panel still follows)" data-testid="turn-reply-waiting-dismiss" @click="$emit('dismiss-waiting')">×</button>
    </p>
    <p v-if="error" id="pf-reply-err" class="pf-err" role="alert" data-testid="turn-reply-error">{{ error }}</p>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import PortfolioReplyAttachments from './PortfolioReplyAttachments.vue'
import { clipboardFiles } from '@/composables/useAttachments'
import { useUIStore } from '@/stores/ui'
import { isPlainEnter, isQueueChord, isSendChord } from '@/utils/portfolioReply'
import { OPEN_SESSION_LABEL } from '@/utils/portfolioTurns'

// Issue #2461 (P12, PR-B): the docked reply bar. Collapsed it is one thin line; expanded it is one row (growing
// textarea up to 120 px, compact Send, ×). Pure view: the controller owns draft / sending / error and the send.
// Desktop (>= 768 px, the session box's rule): Enter sends, Shift+Enter inserts a newline; phones: Enter inserts a newline. Ctrl/Cmd+Enter also sends. Expanding focuses the textarea,
// collapsing returns focus to the bar.
const props = defineProps({
  name: { type: String, default: '' },
  state: { type: Object, required: true },
  expanded: { type: Boolean, default: false },
  draft: { type: String, default: '' },
  sending: { type: Boolean, default: false },
  error: { type: String, default: '' },
  pending: { type: Object, default: null },
  waiting: { type: Object, default: null }, // issue 2613: {count, kind paused|start|idle, dismissed} own queued items waiting for their turn
  queued: { type: Object, default: null }, // issue 2521: {count, paused} pending items of the session's queue
  // issue 2532: the session's attachments (the list the session message box shows too): {items, valid, failed, uploading}
  attachments: { type: Object, default: () => ({ items: [], valid: 0, failed: 0, uploading: false }) },
})
const emit = defineEmits(['expand', 'collapse', 'update:draft', 'send', 'send-later', 'attach', 'remove-attachment', 'open-queue', 'open-session', 'dismiss-waiting'])

const uiStore = useUIStore()
const barEl = ref(null)
const fileEl = ref(null)
// issue 2532: a message may be attachments only; nothing sends while an upload is in flight or when every attachment failed and there is no text
const nAtt = computed(() => props.attachments.items.length)
const canSend = computed(() => (!!props.draft.trim() || props.attachments.valid > 0) && !props.attachments.uploading)
const sendLabel = computed(() => (props.attachments.uploading ? 'Uploading…' : props.sending ? 'Sending…' : props.state.label))
const attachStatus = computed(() => {
  const n = props.attachments.failed
  return n ? `${n} attachment${n === 1 ? '' : 's'} failed. Remove ${n === 1 ? 'it' : 'them'} to send the rest.` : ''
})
function onPick(e) { const files = Array.from(e.target.files || []); e.target.value = ''; if (files.length) emit('attach', files) }
// text paste stays text; clipboard images / files become chips and the text is left untouched (AC8)
function onPaste(e) {
  const files = clipboardFiles(e, { files: true })
  if (files.length) { e.preventDefault(); emit('attach', files) }
}
const taEl = ref(null)
const placeholder = computed(() => (props.state.kind === 'later' ? `Queue a message for ${props.name || 'session'} (stopped)` : `Reply or steer ${props.name || 'session'}`))
// issue #2520: a draft (shared with the session's message box) shows on the collapsed bar
const hasDraft = computed(() => !!props.draft.trim())
const draftPreview = computed(() => props.draft.trim().split('\n')[0])
const mode = computed(() => (!props.state.enabled ? 'disabled' : props.expanded ? 'expanded' : 'collapsed'))
// issue 2510: a sent message waits for the turn it starts (the controller moves the view there, or drops the wait after ~30 s)
const pendingText = computed(() => {
  const p = props.pending
  if (!p) return ''
  const many = p.count > 1
  if (p.queued) return many ? `${p.count} messages sent now: this panel moves to the first turn when the session starts it` : 'Message sent now: this panel moves to the new turn when the session starts it'
  return many ? `${p.count} messages sent, waiting for the session to start the turn` : 'Message sent, waiting for the session to start the turn'
})
const waitingText = computed(() => {
  const w = props.waiting
  if (!w) return ''
  const base = w.kind === 'paused' ? 'Queued: the queue is paused' : w.kind === 'start' ? 'Queued: will start the session and send' : 'Queued: sends when the session is idle'
  return w.count > 1 ? `${base} (${w.count} messages)` : base
})
// AC9 (issue 2521): one sentence that tells the two actions apart
const hint = computed(() => {
  const keys = uiStore.isMobile ? '' : 'Enter to send, Shift+Enter for a new line. '
  if (props.state.kind === 'queue') return `${keys}Send now reaches the running session immediately; Send when idle waits until its work is done and does not interrupt it.`
  if (props.state.kind === 'later') return `${keys}The session is stopped: Send when idle queues the message and starts the session to deliver it.`
  return keys.trim()
})
const laterKeys = 'Ctrl/Cmd+Alt+Enter'
const shortcuts = computed(() => {
  const keys = ['Control+Enter', 'Meta+Enter']
  if (props.state.delayed) keys.push('Control+Alt+Enter', 'Meta+Alt+Enter')
  return (uiStore.isMobile ? keys : ['Enter', ...keys]).join(' ')
})
const laterShortcuts = 'Control+Alt+Enter Meta+Alt+Enter'
const queuedTitle = computed(() => `${props.queued?.count} queued message${props.queued?.count === 1 ? '' : 's'}${props.queued?.paused ? ', queue paused' : ''}: open the session's Queue panel`)
const describedBy = computed(() => [hint.value ? 'pf-reply-hint' : null, props.error ? 'pf-reply-err' : null].filter(Boolean).join(' ') || null)

function autosize() {
  const el = taEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 120)}px`
}
function onInput(e) { emit('update:draft', e.target.value); autosize() }
// Enter and Ctrl/Cmd+Enter run the primary action (immediate; where there is none (stopped session) it queues). Ctrl/Cmd+Alt+Enter always queues.
// Enter with nothing to send is a no-op that keeps the text as it is.
function onKeydown(e) {
  if (isQueueChord(e)) { e.preventDefault(); if (props.state.delayed) submitLater() } else if (isSendChord(e) || (!uiStore.isMobile && isPlainEnter(e))) { e.preventDefault(); submit() }
}
function submit() {
  if (props.sending || !canSend.value) return
  if (props.state.immediate) emit('send')
  else if (props.state.delayed) emit('send-later')
}
function submitLater() { if (!props.sending && canSend.value && props.state.delayed) emit('send-later') }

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
.pf-row { flex: 1 1 100%; min-width: 0; display: flex; gap: 8px; align-items: flex-start; } /* min-width 0: the form's automatic minimum would otherwise include the textarea's intrinsic width (issue #2549, 360 px) */
.pf-row textarea { flex: 1; min-width: 0; min-height: 36px; max-height: 120px; resize: none; overflow: auto; padding: 7px 8px; line-height: 20px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font: inherit; font-size: 14px; }
.pf-send { flex: none; min-height: 36px; padding: 0 14px; border: 1px solid var(--pf-accent-btn); border-radius: 6px; background: var(--pf-accent-btn); color: var(--pf-on-accent); font-size: 13px; cursor: pointer; }
.pf-send:disabled { opacity: 0.55; cursor: default; }
.pf-later { flex: none; min-height: 36px; padding: 0 12px; border: 1px solid var(--pf-accent); border-radius: 6px; background: var(--pf-card); color: var(--pf-accent); font-size: 13px; cursor: pointer; }
.pf-later:hover:not(:disabled) { background: var(--pf-accent-soft); }
.pf-later:disabled { opacity: 0.55; cursor: default; }
/* two actions: the textarea takes its own line, the actions share the next one (fits 360 px with 44 px targets) */
.pf-two { flex-wrap: wrap; }
.pf-two textarea { flex: 1 1 100%; }
.pf-two .pf-send, .pf-two .pf-later { flex: 1 1 0; min-width: 0; }
.pf-two .pf-x { margin-left: auto; }
.pf-wait-x { margin-left: 6px; border: 0; background: none; color: inherit; cursor: pointer; font-size: 14px; line-height: 1; padding: 2px 6px; }
.pf-queued { flex: none; min-height: 36px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 999px; background: var(--pf-accent-soft); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
.pf-queued:hover { border-color: var(--pf-accent); }
.pf-draft-att { color: var(--pf-text); border-color: var(--pf-line); }
.pf-attach { flex: none; width: 36px; min-height: 36px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 16px; line-height: 1; cursor: pointer; }
.pf-attach:hover:not(:disabled) { background: var(--pf-accent-soft); }
.pf-attach:disabled { opacity: 0.55; cursor: default; }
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
/* Issue #2549: with 36 px buttons the single-action row (textarea + Send + Attach + x) fits 360 px on ONE line, so expanding the bar keeps its height; only the
   two-action layout (Send now + Send when idle) still gives the textarea its own line (`.pf-two`). */
/* Issue #2549: the expanded row's buttons keep the collapsed bar's height (36 px) on a coarse pointer too, so expanding does not change the row;
   the 44 px touch target comes from a transparent ::before (5 px around the 34 px padding box of the 36 px button; the 8 px gaps keep neighbours from overlapping). The text area
   keeps its 36 px minimum (a text field, not a button). */
@media (pointer: coarse) {
  .pf-dock { gap: 8px; }
  .pf-bar, .pf-open, .pf-send, .pf-later, .pf-queued, .pf-attach, .pf-x { position: relative; }
  .pf-bar::before, .pf-open::before, .pf-send::before, .pf-later::before, .pf-queued::before, .pf-attach::before, .pf-x::before { content: ''; position: absolute; inset: -5px; }
}
</style>
