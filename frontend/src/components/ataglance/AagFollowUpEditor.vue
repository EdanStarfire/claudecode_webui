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
    <template v-else-if="editor.kind === 'done'">
      <template v-if="!editor.markDoneOnly">
      <p v-if="editor.gone" class="aag-fu-note" role="status" data-testid="aag-fu-gone">This follow-up is no longer open (it was closed or removed while you were writing). Your text is kept; you can still send it.</p>
      <p v-if="editor.closedNotice" class="aag-fu-note" role="status" data-testid="aag-fu-closed-notice">{{ editor.closedNotice }}</p>
      <p class="aag-fu-delivery" role="status" :class="{ 'aag-fu-delivery-stop': !line.canSend }" data-testid="aag-fu-delivery">{{ line.text }}</p>
      <p v-if="noTools" class="aag-fu-note" data-testid="aag-fu-no-tools">This session was started before follow-up tools existed. The agent cannot update or close the item until the session is restarted.</p>
        <div v-if="!line.canSend && session" class="aag-fu-buttons">
          <button type="button" class="aag-btn aag-btn-primary" :disabled="restarting" data-testid="aag-fu-restart" @click="actions2.restart(followup.session_id)">{{ restarting ? 'Restarting…' : 'Restart session' }}</button>
        </div>
      </template>
      <p v-else class="aag-fu-hint" :id="hintId">Your reply is already on its way. Marking this done sends nothing more.</p>
      <div class="aag-fu-field">
        <label :for="replyId">{{ editor.markDoneOnly ? 'Reason (optional)' : 'Your reply or reason' }}</label>
        <textarea :id="replyId" ref="first" v-model="editor.reply" class="aag-fu-input" rows="3" :maxlength="editor.markDoneOnly ? REASON_MAX : undefined" :aria-invalid="!!editor.errors?.reply" :aria-describedby="editor.markDoneOnly ? captionId : `${targetId} ${captionId}`" data-testid="aag-fu-reply-text"></textarea>
        <span v-if="!editor.markDoneOnly" :id="targetId" class="visually-hidden" data-testid="aag-fu-reply-target">Replying to {{ sessionName }} about: {{ followup.what }}</span>
        <p v-if="editor.errors?.reply" class="aag-fu-error" data-testid="aag-fu-field-error">{{ editor.errors.reply }}</p>
      </div>
      <div class="aag-fu-buttons" @focusin="onFocus" @mouseover="onFocus" @mouseleave="caption = ''">
        <template v-if="!editor.markDoneOnly">
          <template v-if="editor.closedNotice || editor.gone">
            <button type="button" class="aag-btn aag-btn-primary" :disabled="busy || !line.canSend" data-cap="send" title="Sends the text to the session" data-testid="aag-fu-send-anyway" @click="actions.sendReply(followup, editor, false, true)">Send anyway</button>
          </template>
          <template v-else>
            <button type="button" class="aag-btn aag-btn-primary" :disabled="busy || !line.canSend" data-cap="send" title="Sends the text to the session" data-testid="aag-fu-send-reply" @click="actions.sendReply(followup, editor, false)">Send reply</button>
            <button type="button" class="aag-btn" :disabled="busy || !line.canSend" data-cap="both" title="Sends the text to the session and marks the item done with it as the reason" data-testid="aag-fu-reply-done" @click="actions.sendReply(followup, editor, true)">Reply and mark done</button>
          </template>
        </template>
        <button v-if="!editor.gone" type="button" class="aag-btn" :disabled="busy" data-cap="done" title="Nothing is sent to the session" data-testid="aag-fu-submit" @click="actions.done(followup, editor)">Mark done</button>
      </div>
      <p :id="captionId" class="aag-fu-hint" data-testid="aag-fu-caption">{{ captionText }}</p>
    </template>
    <template v-else>
      <p class="aag-fu-hint" :id="hintId">Hides this follow-up unless the agent updates it. Nothing is sent to the session.</p>
      <div class="aag-fu-field">
        <label :for="reasonId">Reason (optional)</label>
        <textarea :id="reasonId" ref="first" v-model="editor.reason" class="aag-fu-input" rows="2" :maxlength="REASON_MAX" :aria-describedby="hintId" data-testid="aag-fu-reason"></textarea>
      </div>
      <div class="aag-fu-buttons">
        <button type="submit" class="aag-btn aag-btn-primary" :disabled="busy" data-testid="aag-fu-submit">Ignore</button>
      </div>
    </template>
    <p v-if="editor.error" class="aag-fu-error" role="alert" data-testid="aag-fu-error">{{ editor.error }}</p>
    <div class="aag-fu-buttons"><button type="button" class="aag-btn" data-testid="aag-fu-cancel" @click="actions.closeEditor(editor.key)">Cancel</button></div>
  </form>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { useSessionStore } from '@/stores/session'
import { useFollowUpsStore } from '@/stores/followups'
import { addDays, dateLabel, deliveryLine, isDate, REASON_MAX } from '@/utils/followups'

// Issue #2636: the inline editor of one row: Respond (issue #2637: the reply composer: Send reply, Reply and mark done, or Mark done), Ignore (optional reason) and
// Snooze (Tomorrow, Next week or a date after today). Text lives on the editor object (composables/useFollowUps.js), so a failed
// request keeps it. Typed text is plain text; only the two reply buttons send anything to the session.
const props = defineProps({ followup: { type: Object, required: true }, editor: { type: Object, required: true } })
const actions2 = useAtAGlanceActions()
const actions = actions2.followUps
const sessionStore = useSessionStore()
const followUpsStore = useFollowUpsStore()
const session = computed(() => sessionStore.sessions.get(props.followup.session_id))
const sessionName = computed(() => (session.value?.name || '').trim() || props.followup.session_id)
const line = computed(() => deliveryLine(session.value))
const noTools = computed(() => followUpsStore.noToolsSessions.has(props.followup.session_id))
const restarting = computed(() => actions2.busyIds.value.has(props.followup.session_id))
const today = actions.today
const uid = Math.random().toString(36).slice(2, 8)
const hintId = `aag-fu-hint-${uid}`
const reasonId = `aag-fu-reason-${uid}`
const targetId = `aag-fu-target-${uid}`
const captionId = `aag-fu-caption-${uid}`
const caption = ref('')
const CAPTIONS = {
  send: 'Send reply: the text goes to the session as your reply. Text is required.',
  both: 'Reply and mark done: the text goes to the session and is also the reason it is closed. Text is required.',
  done: 'Mark done: nothing is sent to the session. The text, if any, is kept as the reason.',
}
const captionText = computed(() => caption.value || (props.editor.markDoneOnly ? 'Marking done: nothing is sent to the session.' : 'Send reply and Reply and mark done send the text to the session. Mark done: nothing is sent to the session.'))
function onFocus(event) {
  const cap = event.target.closest?.('[data-cap]')?.dataset.cap
  if (cap) caption.value = CAPTIONS[cap]
}
const replyId = `aag-fu-replytext-${uid}`
const dateId = `aag-fu-date-${uid}`
const errId = `aag-fu-err-${uid}`
const first = ref(null)
const dateError = ref('')
const busy = computed(() => props.editor.busy || actions.busy(props.followup.followup_id))

onMounted(() => first.value?.focus())

function pick(days) { actions.snooze(props.followup, addDays(today.value, days), props.editor) }
function submit() {
  const { kind } = props.editor
  if (kind === 'ignore') return actions.ignore(props.followup, props.editor)
  const date = props.editor.date
  dateError.value = !isDate(date) ? 'Pick a date.' : date <= today.value ? 'Pick a date after today.' : ''
  if (!dateError.value) actions.snooze(props.followup, date, props.editor)
}
</script>
