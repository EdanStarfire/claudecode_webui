<template>
  <form class="aag-fu-editor" :data-testid="`aag-fu-editor-${editor.kind}`" @submit.prevent="submit">
    <template v-if="editor.kind === 'snooze'">
      <p class="aag-fu-hint" :id="hintId">Bring it back on a later day. It returns to the list at 08:00 server time.</p>
      <div class="aag-fu-choices" role="group" :aria-labelledby="hintId">
        <button type="button" class="aag-btn" :disabled="busy" data-testid="aag-fu-snooze-tomorrow" @click="pick(1)">Tomorrow <span class="aag-fu-faint">{{ dateLabel(addDays(today, 1), today) }}</span></button>
        <button type="button" class="aag-btn" :disabled="busy" data-testid="aag-fu-snooze-week" @click="pick(7)">Next week <span class="aag-fu-faint">{{ dateLabel(addDays(today, 7), today) }}</span></button>
      </div>
      <div class="aag-fu-field">
        <label :for="dateId">Or pick a date</label>
        <div class="aag-fu-inline">
          <input :id="dateId" ref="first" v-model="editor.date" type="date" class="aag-fu-input" :min="addDays(today, 1)" :aria-invalid="!!dateError" :aria-describedby="dateError ? errId : undefined" data-testid="aag-fu-snooze-date" />
          <button type="submit" class="aag-btn aag-btn-primary" :disabled="busy" data-testid="aag-fu-snooze-submit">Snooze</button>
        </div>
        <p v-if="dateError" :id="errId" class="aag-fu-error" data-testid="aag-fu-field-error">{{ dateError }}</p>
      </div>
    </template>
    <template v-else>
      <p class="aag-fu-hint" :id="hintId">
        {{ editor.kind === 'done' ? 'Marks this follow-up done. Nothing is sent to the session.' : 'Hides this follow-up unless the agent updates it. Nothing is sent to the session.' }}
      </p>
      <div class="aag-fu-field">
        <label :for="reasonId">Reason (optional)</label>
        <textarea :id="reasonId" ref="first" v-model="editor.reason" class="aag-fu-input" rows="2" :maxlength="REASON_MAX" :aria-describedby="hintId" data-testid="aag-fu-reason"></textarea>
      </div>
      <div class="aag-fu-buttons">
        <button type="submit" class="aag-btn aag-btn-primary" :disabled="busy" data-testid="aag-fu-submit">{{ editor.kind === 'done' ? 'Mark done' : 'Ignore' }}</button>
      </div>
    </template>
    <p v-if="editor.error" class="aag-fu-error" role="alert" data-testid="aag-fu-error">{{ editor.error }}</p>
    <div class="aag-fu-buttons"><button type="button" class="aag-btn" data-testid="aag-fu-cancel" @click="actions.closeEditor(editor.key)">Cancel</button></div>
  </form>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { addDays, dateLabel, isDate, REASON_MAX } from '@/utils/followups'

// Issue #2636: the inline editor of one row: Respond ("Mark done" only; sending a reply is AG9), Ignore (optional reason) and
// Snooze (Tomorrow, Next week or a date after today). Text lives on the editor object (composables/useFollowUps.js), so a failed
// request keeps it. Typed text is plain text; nothing is sent to the session.
const props = defineProps({ followup: { type: Object, required: true }, editor: { type: Object, required: true } })
const actions = useAtAGlanceActions().followUps
const today = actions.today
const uid = Math.random().toString(36).slice(2, 8)
const hintId = `aag-fu-hint-${uid}`
const reasonId = `aag-fu-reason-${uid}`
const dateId = `aag-fu-date-${uid}`
const errId = `aag-fu-err-${uid}`
const first = ref(null)
const dateError = ref('')
const busy = computed(() => props.editor.busy || actions.busy(props.followup.followup_id))

onMounted(() => first.value?.focus())

function pick(days) { actions.snooze(props.followup, addDays(today.value, days), props.editor) }
function submit() {
  const { kind } = props.editor
  if (kind === 'done') return actions.done(props.followup, props.editor)
  if (kind === 'ignore') return actions.ignore(props.followup, props.editor)
  const date = props.editor.date
  dateError.value = !isDate(date) ? 'Pick a date.' : date <= today.value ? 'Pick a date after today.' : ''
  if (!dateError.value) actions.snooze(props.followup, date, props.editor)
}
</script>
