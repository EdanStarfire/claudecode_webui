<template>
  <div class="pf-ans" data-testid="turn-answer" data-no-step :data-state="st" :data-phase="phase || ''">
    <div class="pf-ans-live" role="status" aria-live="polite" data-testid="turn-answer-status">
      <p v-if="notice" class="pf-ans-note" :class="{ 'pf-err': notice.tone === 'error' }" :role="notice.tone === 'error' ? 'alert' : null">{{ notice.text }}</p>
    </div>
    <template v-if="showControls">
      <template v-if="showAllow">
        <div v-if="grant.faithful" class="pf-grant" data-testid="turn-grant">
          <p class="pf-grant-h">“Allow for this session” also grants:</p>
          <ul><li v-for="(g, i) in grant.items" :key="i">{{ g }}</li></ul>
        </div>
        <div class="pf-choices" role="group" aria-label="Permission choices">
          <button type="button" class="pf-btn pf-primary" data-testid="turn-allow-once" :disabled="busy" @click="allowOnce">Allow once</button>
          <button v-if="grant.faithful" type="button" class="pf-btn" data-testid="turn-allow-session" :disabled="busy" @click="allowSession">Allow for this session</button>
        </div>
      </template>
      <div class="pf-slot">
        <label :for="noteId">Or tell {{ name }} what to do instead / why you are denying</label>
        <div class="pf-slotrow">
          <textarea :id="noteId" v-model="note" rows="2" maxlength="2000" :disabled="busy" placeholder="Optional: what to do instead, or why" data-testid="turn-deny-note" />
          <button type="button" class="pf-btn pf-danger" data-testid="turn-deny" :disabled="busy" @click="deny">Deny</button>
        </div>
      </div>
    </template>
    <div v-if="keptText.length" class="pf-kept" data-testid="turn-kept-draft">
      <p class="pf-kept-h">Your unsent text (read-only, you can copy it):</p>
      <p v-for="(t, i) in keptText" :key="i" class="pf-kept-t">{{ t }}</p>
    </div>
    <p v-if="showOpen" class="pf-ans-open"><button type="button" class="pf-btn pf-link" data-testid="turn-answer-open" @click="$emit('open-session')">{{ OPEN_SESSION_LABEL }}</button></p>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { buildAllowPayload, buildDenyPayload } from '@/utils/permissionAnswer'
import { OPEN_SESSION_LABEL } from '@/utils/portfolioTurns'
import { answerNotice, answerState, canAllow, sessionGrant } from '@/utils/portfolioAnswer'

// Issue #2461 (P12): answer a permission prompt from the turn panel. Click-only, no default focus, no Enter-to-allow.
// The controller owns the lock, the live recheck and the outcome mapping; this component only builds the payload.
const props = defineProps({
  prompt: { type: Object, required: true },
  ctl: { type: Object, required: true },
  sessionState: { type: String, default: null },
  turnStatus: { type: String, default: 'waiting_on_you' },
  active: { type: Boolean, default: true },
  name: { type: String, default: 'the agent' },
})
defineEmits(['open-session'])

const rid = computed(() => props.prompt.requestId)
// issue #2520: the note is the shared permission draft (also shown by the session's prompt); every keystroke writes the store
const note = computed({
  get: () => props.ctl.permissionDraft(rid.value).note,
  set: (v) => props.ctl.setPermissionDraft(rid.value, { ...props.ctl.permissionDraft(rid.value), note: v }),
})
const keptText = computed(() => props.ctl.keptDraft(rid.value) || [])
const entry = computed(() => props.ctl.answers[rid.value] || null)
const phase = computed(() => entry.value?.phase || null)
const st = computed(() => answerState(props.prompt, { sessionState: props.sessionState, turnStatus: props.turnStatus }))
const grant = computed(() => sessionGrant(props.prompt))
const busy = computed(() => phase.value === 'sending')
const notice = computed(() => answerNotice(st.value, phase.value, { active: props.active, error: entry.value?.error }))
const showControls = computed(() => {
  if (phase.value === 'sending') return true
  const c = notice.value?.controls
  return notice.value ? !!c : true
})
const showAllow = computed(() => canAllow(st.value) && props.active && showControls.value && notice.value?.controls !== 'deny')
const showOpen = computed(() => st.value === 'too_large' || st.value === 'stale' || phase.value === 'stopped')
const noteId = computed(() => `pf-note-${rid.value}`)

const allowOnce = () => props.ctl.answer(props.prompt, buildAllowPayload())
// the payload is the one `sessionGrant` listed above, never rebuilt from the raw suggestions here
const allowSession = () => { if (grant.value.faithful) props.ctl.answer(props.prompt, grant.value.payload) }
const deny = () => props.ctl.answer(props.prompt, buildDenyPayload(note.value.trim() || null))
</script>

<style scoped>
.pf-ans { margin-top: 10px; }
.pf-ans-note { margin: 4px 0 8px; padding: 7px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); font-size: 13px; overflow-wrap: anywhere; }
.pf-ans-note.pf-err { border-color: var(--pf-st-error); background: color-mix(in srgb, var(--pf-st-error) 10%, var(--pf-card)); }
.pf-grant { margin: 8px 0 0; padding: 7px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); font-size: 12.5px; }
.pf-grant-h { margin: 0 0 4px; color: var(--pf-muted); }
.pf-grant ul { margin: 0; padding-left: 18px; max-height: 120px; overflow: auto; }
.pf-grant li { overflow-wrap: anywhere; }
.pf-choices { display: flex; flex-wrap: wrap; gap: 12px; margin: 8px 0 12px; }
.pf-choices .pf-btn { flex: 1 1 140px; min-width: 0; }
.pf-slot { margin-top: 12px; }
.pf-slot label { display: block; font-size: 12.5px; color: var(--pf-muted); margin-bottom: 4px; }
.pf-slotrow { display: flex; gap: 12px; align-items: flex-start; }
.pf-slotrow textarea { flex: 1; min-width: 0; min-height: 44px; max-height: 120px; resize: vertical; padding: 8px; line-height: 20px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font: inherit; }
.pf-slotrow textarea:disabled { opacity: .6; }
.pf-btn { min-height: 44px; min-width: 44px; padding: 0 14px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; cursor: pointer; }
.pf-btn:not(:disabled):hover { background: var(--pf-accent-soft); }
.pf-btn:disabled { opacity: .5; cursor: not-allowed; }
.pf-primary { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 600; }
.pf-primary:not(:disabled):hover { background: var(--pf-accent-btn); filter: brightness(1.1); }
.pf-danger { border-color: var(--pf-st-error); flex: none; }
.pf-link { border-color: var(--pf-accent); color: var(--pf-accent); font-weight: 600; }
.pf-ans-open { margin: 8px 0 0; }
.pf-kept { margin: 8px 0 0; padding: 7px 10px; border: 1px dashed var(--pf-line); border-radius: 6px; font-size: 12.5px; }
.pf-kept-h { margin: 0 0 4px; color: var(--pf-muted); }
.pf-kept-t { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
</style>
