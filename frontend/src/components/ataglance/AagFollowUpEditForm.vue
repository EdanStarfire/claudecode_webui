<template>
  <form class="aag-fu-editor aag-fu-edit" data-testid="aag-fu-editor-edit" novalidate @submit.prevent="actions.edit(followup, editor)">
    <p class="aag-fu-hint">Changes this follow-up in place. Nothing is sent to the session; the agent sees the new values when it lists its follow-ups.</p>
    <p v-if="editor.gone" class="aag-fu-note" role="status" data-testid="aag-fu-edit-gone">This follow-up was closed or removed while you were editing, so it cannot be saved. Your text is kept; Cancel closes the form.</p>
    <p v-else-if="editor.stale" class="aag-fu-note" role="status" data-testid="aag-fu-edit-stale">This follow-up was changed elsewhere while you were editing. Your text is kept and nothing is overwritten; the row shows the current values.</p>
    <div class="aag-fu-field">
      <label :for="ids.what">What</label>
      <textarea :id="ids.what" ref="whatEl" v-model="editor.what" class="aag-fu-input" rows="2" :maxlength="WHAT_MAX" :disabled="locked" :aria-invalid="!!editor.errors.what" :aria-describedby="editor.errors.what ? ids.whatErr : undefined" data-testid="aag-fu-what-input"></textarea>
      <p v-if="editor.errors.what" :id="ids.whatErr" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.what }}</p>
    </div>
    <div class="aag-fu-field">
      <label :for="ids.why">Why (optional)</label>
      <textarea :id="ids.why" v-model="editor.why" class="aag-fu-input" rows="2" :disabled="locked" :aria-invalid="!!editor.errors.why" :aria-describedby="editor.errors.why ? ids.whyErr : undefined" data-testid="aag-fu-why-input"></textarea>
      <p v-if="editor.errors.why" :id="ids.whyErr" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.why }}</p>
    </div>
    <fieldset class="aag-fu-field aag-fu-radios" :disabled="locked">
      <legend>Who acts</legend>
      <label><input v-model="editor.direction" type="radio" :name="ids.dir" value="you" data-testid="aag-fu-dir-you" /> Next from me</label>
      <label><input v-model="editor.direction" type="radio" :name="ids.dir" value="others" data-testid="aag-fu-dir-others" /> Waiting on someone</label>
    </fieldset>
    <div v-if="editor.direction === 'others'" class="aag-fu-field">
      <label :for="ids.who">Who</label>
      <input :id="ids.who" v-model="editor.who" type="text" class="aag-fu-input" :maxlength="WHO_MAX" :disabled="locked" :aria-invalid="!!editor.errors.who" :aria-describedby="editor.errors.who ? ids.whoErr : undefined" data-testid="aag-fu-who-input" />
      <p v-if="editor.errors.who" :id="ids.whoErr" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.who }}</p>
    </div>
    <div class="aag-fu-field">
      <label :for="ids.due">{{ editor.direction === 'others' ? 'Check in on' : 'Due' }}{{ editor.direction === 'others' ? '' : ' (optional)' }}</label>
      <div class="aag-fu-inline">
        <input :id="ids.due" v-model="editor.due" type="date" class="aag-fu-input" :min="snoozed ? addDays(today, 1) : undefined" :disabled="locked" :aria-invalid="!!editor.errors.due" :aria-describedby="describedDue" data-testid="aag-fu-due-input" />
        <button type="button" class="aag-btn" :disabled="locked || !editor.due" data-testid="aag-fu-due-clear" @click="editor.due = ''">No date</button>
      </div>
      <p v-if="editor.errors.due" :id="ids.dueErr" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.due }}</p>
      <p v-if="clearsSnooze" :id="ids.dueHint" class="aag-fu-note" role="status" data-testid="aag-fu-edit-clears-snooze">Without a date this snoozed item returns to your open next actions when you save.</p>
    </div>
    <p v-if="editor.error" class="aag-fu-error" role="alert" data-testid="aag-fu-error">{{ editor.error }}</p>
    <div class="aag-fu-buttons">
      <button type="submit" class="aag-btn aag-btn-primary" :disabled="editor.busy || editor.gone" data-testid="aag-fu-edit-submit">Save</button>
      <button type="button" class="aag-btn" data-testid="aag-fu-cancel" @click="actions.closeEditor(editor.key)">Cancel</button>
    </div>
  </form>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { WHAT_MAX, WHO_MAX, addDays } from '@/utils/followups'

// Issue #2703: the Edit form of an open or snoozed follow-up (state and Save in composables/useFollowUps.js). Same fields, limits and
// error placement as the Follow up form; an edit may set a past date (the item then reads overdue), a snoozed item needs a later day.
const props = defineProps({ followup: { type: Object, required: true }, editor: { type: Object, required: true } })
const actions = useAtAGlanceActions().followUps
const today = actions.today
const uid = Math.random().toString(36).slice(2, 8)
const ids = Object.fromEntries(['what', 'why', 'who', 'dir', 'due'].flatMap((k) => [[k, `aag-e-${k}-${uid}`], [`${k}Err`, `aag-e-${k}-e-${uid}`]]))
ids.dueHint = `aag-e-due-h-${uid}`
const whatEl = ref(null)
const locked = computed(() => props.editor.busy || props.editor.gone)
const snoozed = computed(() => props.editor.snapshot?.status === 'snoozed')
const clearsSnooze = computed(() => snoozed.value && props.editor.direction === 'you' && !props.editor.due)
const describedDue = computed(() => [props.editor.errors.due && ids.dueErr, clearsSnooze.value && ids.dueHint].filter(Boolean).join(' ') || undefined)
onMounted(() => whatEl.value?.focus())
</script>
