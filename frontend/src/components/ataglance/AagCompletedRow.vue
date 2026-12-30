<template>
  <AagRow :entry="entry" :arrived="arrived" class="aag-done-row">
    <template #meta>
      <span class="aag-fu-chip" :data-tone="followup.status === 'ignored' ? 'none' : 'today'" data-testid="aag-done-status">{{ followup.status === 'ignored' ? 'Ignored' : 'Done' }}</span>
      <span data-testid="aag-done-how">{{ closedHowText(followup) }}</span>
      <span v-if="closedAgo" :title="closedAt" data-testid="aag-done-time">{{ closedAgo }} ago</span>
      <span v-if="deleted" data-testid="aag-done-deleted">Session deleted</span>
    </template>
    <template #detail>
      <p class="aag-fu-what" data-testid="aag-done-what">{{ followup.what }}</p>
      <p v-if="followup.close_reason" class="aag-fu-why" data-testid="aag-done-reason">Reason, from {{ reasonGiver(followup) }}: {{ followup.close_reason }}</p>
      <p v-if="note" class="aag-fu-note" role="status" data-testid="aag-done-note">{{ note }}</p>
      <div v-if="open" class="aag-done-history" data-testid="aag-done-history">
        <p v-if="history.state === 'loading'" class="aag-fu-hint" role="status">Loading history…</p>
        <p v-else-if="history.state === 'failed'" class="aag-fu-hint" role="status" data-testid="aag-done-history-failed">{{ history.error }}</p>
        <ol v-else class="aag-done-history-list">
          <li v-for="(h, i) in history.entries" :key="i" data-testid="aag-done-history-entry">
            <span class="aag-done-history-line">{{ historyLine(h) }}</span>
            <span class="aag-row-meta"> · {{ when(h.at) }}<template v-if="h.turn"> · turn {{ h.turn }}<template v-if="h.run"> of run {{ h.run }}</template></template></span>
            <span v-if="h.reply?.text" class="aag-done-history-text">Reply: {{ h.reply.text }}</span>
            <span v-if="h.reason" class="aag-done-history-text">Reason: {{ h.reason }}</span>
            <span v-if="notSent(h)" class="aag-done-history-text aag-fu-faint" data-testid="aag-done-not-sent">Not sent to the session</span>
          </li>
        </ol>
      </div>
    </template>
    <template #actions>
      <PortfolioIconButton icon="history" v-bind="label('History')" :aria-expanded="open" data-testid="aag-done-history-toggle" @click="toggleHistory" />
      <PortfolioIconButton v-if="!deleted" icon="pane" primary data-aag-open v-bind="label('Open in turn panel')" data-testid="aag-open" @click="openTurn($event.currentTarget)" />
      <button v-if="!deleted" type="button" class="aag-btn" :disabled="busy" :aria-label="`Reopen: ${shorten(followup.what, 60)}`" title="Reopen" data-testid="aag-done-reopen" @click="actions.reopen(followup)">Reopen</button>
    </template>
  </AagRow>
</template>

<script setup>
import { computed, reactive, ref } from 'vue'
import AagRow from './AagRow.vue'
import PortfolioIconButton from '@/components/portfolio/PortfolioIconButton.vue'
import { api } from '@/utils/api'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { formatDuration } from '@/utils/portfolioLabels'
import { closedHowText, historyLine, reasonGiver } from '@/utils/followups'
import { shorten } from '@/utils/atAGlance'

// Issue #2673 (H4): one Completed row. All agent- and owner-written text goes through text interpolation. History is read on demand
// (never part of the list) and expands in place; Open in turn panel goes to the latest turn with an action.
const props = defineProps({ followup: { type: Object, required: true }, arrived: { type: Boolean, default: false } })
const actions = useAtAGlanceActions().followUps
const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const { now } = usePortfolioNow()

const session = computed(() => sessionStore.sessions.get(props.followup.session_id))
const deleted = computed(() => !!props.followup.session_deleted || (sessionStore.sessions.size > 0 && !session.value))
const entry = computed(() => ({
  id: props.followup.followup_id,
  kind: 'followup',
  session: session.value,
  name: (session.value?.name || props.followup.session_name || '').trim() || props.followup.session_id,
  projectName: projectStore.projects.get(session.value?.project_id)?.name || props.followup.project_name || '',
}))
const busy = computed(() => actions.busy(props.followup.followup_id))
const closedAt = computed(() => props.followup.closed_at || '')
const closedAgo = computed(() => {
  const t = Date.parse(closedAt.value)
  return Number.isFinite(t) ? formatDuration(now.value - t) : ''
})
const when = (iso) => {
  const t = Date.parse(iso || '')
  return Number.isFinite(t) ? `${formatDuration(now.value - t)} ago` : ''
}
const label = (verb) => ({ tooltip: verb, label: `${verb}: ${shorten(props.followup.what, 60)}` })

const open = ref(false)
const note = ref('')
const history = reactive({ state: 'idle', entries: [], error: '' })
async function loadHistory() {
  history.state = 'loading'
  try {
    const data = await api.get(`/api/sessions/${props.followup.session_id}/followups/${props.followup.followup_id}/history`)
    history.entries = Array.isArray(data?.history) ? data.history : []
    history.state = 'loaded'
  } catch (error) {
    history.state = 'failed'
    history.error = deleted.value ? 'The history of a deleted session is not available here.' : 'The history could not be loaded.'
  }
  return history.state === 'loaded'
}
function toggleHistory() {
  open.value = !open.value
  if (open.value) loadHistory()
}
/** An owner close that was not sent to the session says so on the closing entry. */
const notSent = (h) => h.actor === 'owner' && (h.to === 'done' || h.to === 'ignored') && !h.reply && !props.followup.sent_to_session && h === closingEntry.value
const closingEntry = computed(() => [...history.entries].reverse().find((h) => h.to === props.followup.status) || null)

async function openTurn(opener) {
  note.value = ''
  if (history.state !== 'loaded' && !(await loadHistory())) {
    actions.openSession(props.followup, opener)
    return
  }
  const last = [...history.entries].reverse().find((h) => Number.isInteger(h.turn))
  const run = session.value?.run_number
  if (last && Number.isInteger(run) && Number.isInteger(last.run) && last.run !== run) {
    note.value = `The turn of the last action (turn ${last.turn}) belongs to an earlier run that is no longer available. The session is opened instead.`
    actions.openSession(props.followup, opener)
    return
  }
  actions.openSession(props.followup, opener, last ? last.turn : null)
}
</script>

<style>
.aag-done-history { margin-top: 6px; padding: 6px 8px; border-left: 3px solid var(--pf-line); background: var(--pf-bg); }
.aag-done-history-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.aag-done-history-line { font-weight: 600; }
.aag-done-history-text { display: block; overflow-wrap: anywhere; white-space: pre-wrap; }
</style>
