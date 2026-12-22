<template>
  <div class="pf-ans" data-testid="turn-question-answer" data-no-step :data-state="st" :data-phase="phase || ''">
    <div class="pf-ans-live" role="status" aria-live="polite" data-testid="turn-answer-status">
      <p v-if="notice" class="pf-ans-note" :class="{ 'pf-err': notice.tone === 'error' }" :role="notice.tone === 'error' ? 'alert' : null">{{ notice.text }}</p>
    </div>
    <template v-if="showControls">
      <fieldset v-for="(q, qi) in prompt.questions" :key="qi" class="pf-qset" :disabled="busy">
        <legend v-if="prompt.questions.length > 1" class="pf-qleg">{{ q.question }}</legend>
        <div class="pf-choices pf-stack" role="group" :aria-label="q.question">
          <button
            v-for="(o, oi) in q.options || []" :key="oi" type="button" class="pf-opt"
            :class="{ 'pf-on': isOn(qi, o.label) }" :aria-pressed="isOn(qi, o.label)" data-testid="turn-option"
            @click="pick(qi, q, o.label)"
          ><b>{{ oi + 1 }}. {{ o.label }}</b><span v-if="o.description">{{ o.description }}</span></button>
        </div>
        <label :for="`${idBase}-${qi}`" class="pf-own">Or answer in your own words</label>
        <textarea
          :id="`${idBase}-${qi}`" rows="2" maxlength="4000" placeholder="Your answer" data-testid="turn-own-words"
          :value="draft.otherTexts[qi] || ''" @input="onOther(qi, q, $event.target.value)"
        />
      </fieldset>
      <div class="pf-slotrow">
        <button type="button" class="pf-btn pf-primary" data-testid="turn-send-answer" :disabled="busy || !complete" @click="send">Send answer</button>
      </div>
    </template>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { OTHER } from '@/utils/permissionAnswer'
import { answerNotice, answerState, questionBody, questionsComplete } from '@/utils/portfolioAnswer'

// Issue #2461 (P12): answer an AskUserQuestion from the turn panel with the same builders as the in-session prompt.
// One single-select question answers on the option click (as in the approved mockup); anything else is chosen,
// then sent with "Send answer".
const props = defineProps({
  prompt: { type: Object, required: true },
  ctl: { type: Object, required: true },
  sessionState: { type: String, default: null },
  turnStatus: { type: String, default: 'waiting_on_you' },
  active: { type: Boolean, default: true },
})

const rid = computed(() => props.prompt.requestId)
const idBase = computed(() => `pf-own-${rid.value}`)
const draft = computed(() => props.ctl.draftFor(rid.value || '_'))
const entry = computed(() => props.ctl.answers[rid.value] || null)
const phase = computed(() => entry.value?.phase || null)
const st = computed(() => answerState(props.prompt, { sessionState: props.sessionState, turnStatus: props.turnStatus }))
const notice = computed(() => answerNotice(st.value, phase.value, { active: props.active, error: entry.value?.error }))
const showControls = computed(() => (phase.value === 'sending' ? true : notice.value ? !!notice.value.controls : true))
const busy = computed(() => phase.value === 'sending')
const direct = computed(() => props.prompt.questions.length === 1 && !props.prompt.questions[0].multiSelect)
const complete = computed(() => questionsComplete(props.prompt.questions, draft.value.selections, draft.value.otherTexts))

const isOn = (qi, label) => {
  const s = draft.value.selections[qi]
  return Array.isArray(s) ? s.includes(label) : s === label
}
function pick(qi, q, label) {
  const sel = draft.value.selections
  if (q.multiSelect) {
    const cur = Array.isArray(sel[qi]) ? [...sel[qi]] : []
    const at = cur.indexOf(label)
    if (at === -1) cur.push(label); else cur.splice(at, 1)
    sel[qi] = cur
    return
  }
  sel[qi] = label
  if (direct.value) {
    draft.value.otherTexts[qi] = ''
    send()
  }
}
function onOther(qi, q, text) {
  const d = draft.value
  d.otherTexts[qi] = text
  const has = !!text.trim()
  if (q.multiSelect) {
    const cur = (Array.isArray(d.selections[qi]) ? d.selections[qi] : []).filter((s) => s !== OTHER)
    d.selections[qi] = has ? [...cur, OTHER] : cur
  } else if (has) d.selections[qi] = OTHER
  else if (d.selections[qi] === OTHER) d.selections[qi] = null
}
const send = () => props.ctl.answer(props.prompt, questionBody(props.prompt, draft.value.selections, draft.value.otherTexts))
</script>

<style scoped>
.pf-ans { margin-top: 10px; }
.pf-ans-note { margin: 4px 0 8px; padding: 7px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); font-size: 13px; overflow-wrap: anywhere; }
.pf-ans-note.pf-err { border-color: var(--pf-st-error); background: color-mix(in srgb, var(--pf-st-error) 10%, var(--pf-card)); }
.pf-qset { border: 0; margin: 0 0 12px; padding: 0; min-width: 0; }
.pf-qleg { font-size: 13px; font-weight: 600; margin: 4px 0; padding: 0; float: none; width: auto; }
.pf-choices { display: flex; flex-direction: column; gap: 12px; margin: 8px 0 12px; }
.pf-opt { display: block; width: 100%; min-height: 44px; text-align: left; padding: 8px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); cursor: pointer; font: inherit; }
.pf-opt b, .pf-opt span { display: block; overflow-wrap: anywhere; }
.pf-opt span { color: var(--pf-muted); font-size: 12.5px; }
.pf-opt:hover { background: var(--pf-accent-soft); }
.pf-opt.pf-on { border: 2px solid var(--pf-accent); padding: 7px 9px; }
.pf-own { display: block; font-size: 12.5px; color: var(--pf-muted); margin-bottom: 4px; }
textarea { width: 100%; min-height: 44px; max-height: 120px; resize: vertical; padding: 8px; line-height: 20px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font: inherit; }
.pf-slotrow { display: flex; gap: 12px; }
.pf-btn { min-height: 44px; min-width: 44px; padding: 0 14px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; cursor: pointer; }
.pf-btn:disabled { opacity: .5; cursor: not-allowed; }
.pf-primary { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 600; }
</style>
