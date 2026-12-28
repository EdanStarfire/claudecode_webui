<template>
  <form class="aag-fu-editor aag-fu-create" data-testid="aag-fu-create-form" novalidate @submit.prevent="actions.submitCreate(editor)">
    <p class="aag-fu-hint">Record the next step. Submitting also marks {{ name }} read.</p>
    <div class="aag-fu-field">
      <label :for="ids.what">What</label>
      <textarea :id="ids.what" ref="whatEl" v-model="editor.what" class="aag-fu-input" rows="2" :maxlength="WHAT_MAX" :disabled="locked" :aria-invalid="!!editor.errors.what" :aria-describedby="editor.errors.what ? ids.whatErr : undefined" data-testid="aag-fu-what-input"></textarea>
      <p v-if="editor.errors.what" :id="ids.whatErr" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.what }}</p>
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
    <fieldset class="aag-fu-field aag-fu-radios" :disabled="locked" :aria-describedby="editor.errors.due ? ids.dueErr : undefined">
      <legend>{{ editor.direction === 'others' ? 'Check in on' : 'Due' }}</legend>
      <label v-for="c in DUE_CHOICES" :key="c.key"><input v-model="editor.dueChoice" type="radio" :name="ids.due" :value="c.key" :data-testid="`aag-fu-due-${c.key}`" /> {{ c.label }}</label>
    </fieldset>
    <p v-if="editor.errors.due" :id="ids.dueErr" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.due }}</p>
    <p v-if="editor.error" class="aag-fu-error" role="alert" data-testid="aag-fu-error">{{ editor.error }}</p>
    <div class="aag-fu-buttons">
      <button type="submit" class="aag-btn aag-btn-primary" :disabled="editor.busy" data-testid="aag-fu-create-submit">{{ editor.createdId ? 'Mark read' : 'Save follow-up' }}</button>
      <button type="button" class="aag-btn" data-testid="aag-fu-cancel" @click="actions.closeEditor(editor.key)">Cancel</button>
    </div>
  </form>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { DUE_CHOICES } from '@/composables/useFollowUps'
import { WHAT_MAX, WHO_MAX } from '@/utils/followups'

// Issue #2636: the Follow up form of an Unread row. The editor state (fields, errors, `createdId`) lives in the composable: after the
// follow-up is saved the fields lock, and a retry only marks the session read (it never creates a second follow-up).
const props = defineProps({ editor: { type: Object, required: true }, name: { type: String, required: true } })
const actions = useAtAGlanceActions().followUps
const uid = Math.random().toString(36).slice(2, 8)
const ids = { what: `aag-c-what-${uid}`, whatErr: `aag-c-what-e-${uid}`, who: `aag-c-who-${uid}`, whoErr: `aag-c-who-e-${uid}`, dir: `aag-c-dir-${uid}`, due: `aag-c-due-${uid}`, dueErr: `aag-c-due-e-${uid}` }
const whatEl = ref(null)
const locked = computed(() => props.editor.busy || !!props.editor.createdId)
onMounted(() => whatEl.value?.focus())
</script>

<style>
.aag-fu-radios { border: 0; margin: 0; padding: 0; min-width: 0; flex-direction: row; flex-wrap: wrap; gap: 4px 14px; }
.aag-fu-radios legend { width: 100%; font-size: 12px; margin: 0 0 2px; padding: 0; float: none; }
.aag-fu-radios label { display: inline-flex; align-items: center; gap: 4px; min-height: 28px; font-size: 13px; }
@media (pointer: coarse) { .aag-fu-radios label { min-height: 44px; } }
</style>
