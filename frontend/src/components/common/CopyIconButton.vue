<template>
  <span class="cib" :data-state="state">
    <button
      type="button"
      class="cib-btn"
      :aria-label="label"
      :title="state === 'copied' ? 'Copied!' : label"
      :disabled="disabled || working"
      :aria-busy="busy || working ? 'true' : null"
      :data-testid="testid"
      @click="copy"
    >
      <svg v-if="state === 'copied'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <polyline points="20 6 9 17 4 12"></polyline>
      </svg>
      <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
      </svg>
    </button>
    <span v-if="announce" class="cib-sr" role="status" aria-live="polite" data-testid="copy-icon-live">{{ live }}</span>
    <span v-if="note" class="cib-note" :data-kind="note.kind" aria-hidden="true" data-testid="copy-icon-note">{{ note.text }}</span>
  </span>
</template>

<script setup>
import { onBeforeUnmount, ref } from 'vue'

// Issues #2699 / #2700: the small clipboard icon button (same icon, size and border as the session view's copy button,
// but always visible). `getText` is read at click time and may be async (the button is busy meanwhile; an error with `userMessage` replaces `errorText`); `null` or an empty string copies nothing. The copy is
// `navigator.clipboard.writeText` like the session messages, with no fallback; a refused copy is shown and announced and
// clears by itself (CHECK_MS / NOTE_MS) or on the next copy. The note floats over the content below, so nothing moves.
const CHECK_MS = 2000
const NOTE_MS = 5000
const props = defineProps({
  label: { type: String, required: true },
  getText: { type: Function, required: true },
  partial: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  busy: { type: Boolean, default: false },
  testid: { type: String, default: 'copy-icon-btn' },
  errorText: { type: String, default: 'Could not copy.' },
  announce: { type: Boolean, default: true }, // false: the host owns the live region
})
const emit = defineEmits(['start', 'copied', 'failed'])
const working = ref(false) // while `getText` runs; the button is disabled and busy, its size never changes
const state = ref('idle')
const note = ref(null)
const live = ref('')
let checkTimer = null
let noteTimer = null

function clearTimers() { clearTimeout(checkTimer); clearTimeout(noteTimer) }
function reset() { clearTimers(); state.value = 'idle'; note.value = null; live.value = '' }
function show(kind, text, partialNote) {
  clearTimers()
  state.value = kind === 'error' ? 'idle' : 'copied'
  note.value = kind === 'error' || partialNote ? { kind: partialNote ? 'partial' : kind, text } : null
  live.value = text
  checkTimer = setTimeout(() => { if (state.value === 'copied') state.value = 'idle' }, CHECK_MS)
  noteTimer = setTimeout(() => { note.value = null; live.value = '' }, NOTE_MS)
}

async function copy() {
  if (working.value) return
  reset()
  emit('start')
  let text
  working.value = true
  try {
    text = await props.getText()
    if (typeof text !== 'string' || !text) return
    await navigator.clipboard.writeText(text)
  } catch (e) {
    show('error', e?.userMessage || props.errorText)
    emit('failed', e)
    return
  } finally {
    working.value = false
  }
  show('ok', props.partial ? 'Copied. Not the full message.' : 'Copied.', props.partial)
  emit('copied')
}

onBeforeUnmount(clearTimers)
</script>

<style scoped>
.cib { position: relative; display: inline-flex; flex: none; }
.cib-btn {
  position: relative; display: inline-flex; align-items: center; justify-content: center;
  width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); padding: 0; cursor: pointer;
  border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-muted);
}
.cib-btn:hover:not(:disabled) { background: var(--pf-panel); color: var(--pf-text); }
.cib-btn:disabled { cursor: default; opacity: 0.6; }
.cib-btn[aria-busy='true'] { cursor: progress; }
.cib-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.cib[data-state='copied'] .cib-btn { color: var(--pf-text); }
.cib-note {
  position: absolute; top: calc(100% + 4px); right: 0; z-index: 5; width: max-content; max-width: min(240px, 70vw);
  padding: 4px 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text);
  font-size: 12px; line-height: 1.3; box-shadow: 0 2px 6px color-mix(in srgb, currentColor 20%, transparent);
}
.cib-note[data-kind='error'] { border: 2px solid var(--pf-st-error); }
.cib-note[data-kind='error']::before { content: '! '; font-weight: 700; color: var(--pf-st-error); }
.cib-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (pointer: coarse) {
  .cib-btn::before { content: ''; position: absolute; left: 50%; top: 50%; width: 44px; height: 44px; transform: translate(-50%, -50%); }
}
</style>
