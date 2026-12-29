<template>
  <AagRow :entry="entry" :class="{ 'aag-fu-replied': isReplied }" :data-reply-state="isReplied ? followup.reply?.state || 'queued' : null">
    <template #meta>
      <span class="aag-fu-chip" :data-tone="chip.tone" data-testid="aag-fu-chip">{{ chip.text }}</span>
      <span v-if="followup.status === 'snoozed'" data-testid="aag-fu-snoozed-until">Snoozed until {{ dateLabel(followup.due, today) }}</span>
      <span v-if="followup.direction === 'others' && followup.who" data-testid="aag-fu-who">Waiting on {{ followup.who }}</span>
      <span v-if="followup.direction === 'others'">Waiting {{ waitingText }}</span>
      <span>{{ followup.source === 'agent' ? 'Asked by the agent' : 'Added by you' }}</span>
      <span v-if="followup.agent_updated" class="aag-fu-updated" data-testid="aag-fu-updated">Updated by agent</span>
      <span v-if="isReplied" class="aag-fu-reply-state" data-testid="aag-fu-reply-state">{{ replyText }}</span>
    </template>
    <template #detail>
      <p class="aag-fu-what" data-testid="aag-fu-what">{{ followup.what }}</p>
      <p v-if="followup.why" class="aag-fu-why" :title="followup.why" data-testid="aag-fu-why">{{ shorten(followup.why) }}</p>
      <p v-if="agentNote" class="aag-fu-agent-note" :title="agentNote.text" data-testid="aag-fu-agent-note">Updated by agent: {{ agentNote.text }}<template v-if="agentNoteAge"> · {{ agentNoteAge }} ago</template></p>
      <div v-if="followup.undelivered_reply" class="aag-fu-note aag-fu-undelivered" role="status" data-testid="aag-fu-undelivered">
        <p class="aag-fu-undelivered-head">{{ undeliveredHead }}</p>
        <p class="aag-fu-undelivered-reason" data-testid="aag-fu-undelivered-reason">{{ followup.undelivered_reply.reason }}</p>
        <p v-if="isClosed" class="aag-fu-undelivered-text" data-testid="aag-fu-undelivered-text">{{ followup.undelivered_reply.text }}</p>
        <div v-if="isClosed" class="aag-fu-buttons">
          <button type="button" class="aag-btn aag-btn-primary" :disabled="busy" data-testid="aag-fu-resend" @click="actions.resend(followup)">Send again</button>
          <button type="button" class="aag-btn" :disabled="busy" data-testid="aag-fu-dismiss" @click="actions.dismissUndelivered(followup)">Dismiss</button>
        </div>
        <p v-else class="aag-fu-hint">Your text is in the reply box when you choose Respond.</p>
      </div>
      <p v-if="note" class="aag-fu-note" role="status" data-testid="aag-fu-note">{{ note }}</p>
      <AagFollowUpEditor v-if="editor" :key="editor.key" :followup="followup" :editor="editor" />
    </template>
    <template #actions>
      <template v-if="followup.status === 'replied'">
        <button type="button" class="aag-ib" v-bind="label('Mark done')" :aria-expanded="isOpen('done')" data-testid="aag-fu-respond" @click="toggle('done', $event)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10" /></svg></button>
      </template>
      <template v-else-if="isClosed">
        <button v-if="followup.undelivered_reply" type="button" class="aag-btn" :disabled="busy" data-testid="aag-fu-reopen" @click="actions.reopen(followup)">Reopen</button>
      </template>
      <template v-else-if="followup.status === 'open' || followup.status === 'snoozed'">
        <button v-if="followup.status === 'snoozed'" type="button" class="aag-ib" :disabled="busy" v-bind="label('Reopen')" data-testid="aag-fu-reopen" @click="actions.reopen(followup)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></svg></button>
        <button type="button" class="aag-ib" v-bind="label('Respond to')" :aria-expanded="isOpen('done')" data-testid="aag-fu-respond" @click="toggle('done', $event)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10" /></svg></button>
        <button v-if="hasDue" type="button" class="aag-ib" v-bind="label('Snooze')" :aria-expanded="isOpen('snooze')" data-testid="aag-fu-snooze" @click="toggle('snooze', $event)"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg></button>
        <button type="button" class="aag-ib" v-bind="label('Ignore')" :aria-expanded="isOpen('ignore')" data-testid="aag-fu-ignore" @click="toggle('ignore', $event)"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M6 6l12 12" /></svg></button>
      </template>
      <button v-if="followup.status === 'ignored' && !followup.undelivered_reply" type="button" class="aag-btn" :disabled="busy" :aria-label="`Reopen: ${shorten(followup.what, 60)}`" title="Reopen" data-testid="aag-fu-reopen" @click="actions.reopen(followup)">Reopen</button>
      <button type="button" class="aag-ib aag-ib-primary" data-aag-open v-bind="label('Open session of')" data-testid="aag-open" @click="actions.openSession(followup, $event.currentTarget)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg></button>
    </template>
  </AagRow>
</template>

<script setup>
import { computed } from 'vue'
import AagRow from './AagRow.vue'
import AagFollowUpEditor from './AagFollowUpEditor.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { formatDuration } from '@/utils/portfolioLabels'
import { dateLabel, dueChip, isDate, replyStateText } from '@/utils/followups'
import { shorten } from '@/utils/atAGlance'

// Issue #2636: one follow-up row (both lists and all disclosures). Agent- and owner-written text is shown through text
// interpolation only. Actions are icon buttons with a tooltip and an accessible name that names the item.
const props = defineProps({ followup: { type: Object, required: true } })
const actions = useAtAGlanceActions().followUps
const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const { now } = usePortfolioNow()
const today = actions.today

const session = computed(() => sessionStore.sessions.get(props.followup.session_id))
const entry = computed(() => ({
  id: props.followup.followup_id,
  kind: 'followup',
  session: session.value,
  name: (session.value?.name || '').trim() || props.followup.session_id,
  projectName: projectStore.projects.get(session.value?.project_id)?.name || '',
}))
const isReplied = computed(() => props.followup.status === 'replied')
const isClosed = computed(() => props.followup.status === 'done' || props.followup.status === 'ignored')
const replyText = computed(() => replyStateText(props.followup, session.value))
const undeliveredHead = computed(() => (isClosed.value
  ? 'Your reply did not reach the agent.'
  : 'Your reply was not delivered, so this item is back on the list.'))
const hasDue = computed(() => isDate(props.followup.due))
const chip = computed(() => dueChip(props.followup.due, today.value))
const note = computed(() => actions.notes.value.get(props.followup.followup_id) || '')
const busy = computed(() => actions.busy(props.followup.followup_id))
const editor = computed(() => ['done', 'snooze', 'ignore'].map((k) => actions.editorOf(k, props.followup.followup_id)).find(Boolean) || null)
const isOpen = (kind) => !!actions.editorOf(kind, props.followup.followup_id)
const agentNote = computed(() => {
  const n = props.followup.agent_note
  return n && typeof n.text === 'string' && n.text ? n : null
})
const agentNoteAge = computed(() => {
  const t = Date.parse(agentNote.value?.at || '')
  return Number.isFinite(t) ? formatDuration(now.value - t) : ''
})
const waitingText = computed(() => {
  const t = Date.parse(props.followup.created_at || '')
  return Number.isFinite(t) ? formatDuration(now.value - t) : ''
})

const label = (verb) => ({ title: verb.replace(/ (to|of)$/, ''), 'aria-label': `${verb}: ${shorten(props.followup.what, 60)}` })
function toggle(kind, event) {
  // one editor per row: opening another kind replaces it
  const id = props.followup.followup_id
  for (const k of ['done', 'snooze', 'ignore']) if (k !== kind && actions.editorOf(k, id)) actions.closeEditor(`${k}:${id}`, { restoreFocus: false })
  const f = props.followup
  actions.toggleEditor(kind, id, event.currentTarget, {
    reason: '', date: '', reply: f.undelivered_reply?.text || '', snapshot: f, gone: false, closedNotice: '', markDoneOnly: f.status === 'replied',
  })
}
</script>

<style>
.aag-fu-chip { display: inline-block; padding: 0 8px; margin-right: 6px; border: 1px solid var(--pf-line); border-radius: 10px; font-size: 12px; line-height: 18px; color: var(--pf-text); }
.aag-fu-chip[data-tone='overdue'] { border-color: var(--pf-st-error); font-weight: 600; }
.aag-fu-chip[data-tone='today'] { border-color: var(--pf-accent); font-weight: 600; }
.aag-row[data-kind='followup'] .aag-row-meta > span + span::before { content: '·'; margin: 0 6px; }
.aag-row[data-kind='followup'] .aag-row-meta > .aag-fu-chip + span::before { content: ''; margin: 0; }
.aag-fu-updated { font-weight: 600; color: var(--pf-text); }
.aag-fu-what { margin: 4px 0 0; font-size: 14px; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--pf-text); }
.aag-fu-why { margin: 2px 0 0; font-size: 12px; color: var(--pf-muted); overflow-wrap: anywhere; white-space: pre-wrap; }
.aag-fu-agent-note { margin: 2px 0 0; font-size: 12px; color: var(--pf-text); overflow-wrap: anywhere; white-space: pre-wrap; }
.aag-fu-note { margin: 4px 0 0; padding: 4px 8px; font-size: 12px; border-left: 3px solid var(--pf-st-paused); background: var(--pf-accent-soft); color: var(--pf-text); }
.aag-row.aag-fu-replied { border: 1px dashed var(--pf-muted); border-radius: 6px; padding: 8px; }
.aag-fu-reply-state { font-weight: 600; color: var(--pf-text); }
.aag-fu-undelivered p { margin: 0; }
.aag-fu-undelivered-reason { color: var(--pf-muted); overflow-wrap: anywhere; }
.aag-fu-undelivered-text { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
.aag-fu-delivery { margin: 0; font-size: 12px; color: var(--pf-text); }
.aag-fu-delivery-stop { border-left: 3px solid var(--pf-st-error); padding-left: 6px; }
.aag-fu-faint { color: var(--pf-muted); }

.aag-ib { position: relative; width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); padding: 0; border: 1px solid var(--pf-line); border-radius: var(--hdr-btn-radius, 6px); background: var(--pf-card); color: var(--pf-text); cursor: pointer; }
.aag-ib svg { display: block; margin: auto; width: var(--hdr-icon-size, 16px); height: var(--hdr-icon-size, 16px); fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.aag-ib:disabled { opacity: 0.5; cursor: default; }
.aag-ib:not(:disabled):hover, .aag-ib[aria-expanded='true'] { background: var(--pf-accent-soft); border-color: var(--pf-accent); }
.aag-ib-primary { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); }
.aag-ib-primary:not(:disabled):hover { background: var(--pf-accent-btn); }
.aag-ib:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: 1px; }
@media (pointer: coarse) { .aag-ib::before { content: ''; position: absolute; inset: -8px; } }

.aag-fu-editor { margin-top: 8px; padding: 8px; border: 1px solid var(--pf-line); border-radius: 6px; display: flex; flex-direction: column; gap: 8px; background: var(--pf-bg); }
.aag-fu-hint { margin: 0; font-size: 12px; color: var(--pf-muted); }
.aag-fu-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; min-width: 0; }
.aag-fu-inline, .aag-fu-choices, .aag-fu-buttons { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.aag-fu-input { min-height: 32px; padding: 4px 8px; border: 1px solid var(--pf-line); border-radius: 4px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; max-width: 100%; box-sizing: border-box; }
.aag-fu-input:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.aag-fu-input[aria-invalid='true'] { border-color: var(--pf-st-error); }
textarea.aag-fu-input { width: 100%; resize: vertical; font-family: inherit; }
.aag-fu-error { margin: 0; font-size: 12px; color: var(--pf-text); border-left: 3px solid var(--pf-st-error); padding-left: 6px; overflow-wrap: anywhere; }
@media (max-width: 767px) { .aag-fu-input { font-size: 16px; } }
@media (pointer: coarse) { .aag-fu-input { min-height: 44px; } }
</style>
