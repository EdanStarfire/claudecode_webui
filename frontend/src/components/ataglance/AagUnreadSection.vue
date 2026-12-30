<template>
  <AagSection
    kind="unread"
    title="Unread"
    description="Finished work to review. Nothing needs an immediate answer."
    empty-text="Nothing unread."
    :count="rows.length"
    :status="status"
    @retry="retry"
  >
    <template #actions>
      <button
        v-if="store.unread.length"
        type="button"
        class="aag-btn"
        data-testid="aag-mark-all-read"
        :aria-label="`Mark all ${store.unread.length} unread sessions read`"
        @click="actions.markAllRead(store.unread.map((e) => e.id))"
      >Mark all read</button>
    </template>
    <AagAttentionNotice text="Headlines are unavailable." />
    <AagRow v-for="entry in rows" :key="entry.id" :entry="entry" :arrived="arrived.has(entry.id)">
      <template #meta>
        <span>{{ finishedText(entry) }}</span>
      </template>
      <template #detail>
        <p class="aag-headline" :class="{ 'aag-headline-missing': !headlineOf(entry) }" :title="headlineOf(entry) || undefined" data-testid="aag-headline">{{ headlineOf(entry) || fallbackOf(entry) }}</p>
        <p v-if="tagOf(entry.id)" class="aag-reply-tag" data-testid="aag-reply-tag">
          Answers your reply to “{{ tagOf(entry.id).what }}”<template v-if="tagOf(entry.id).result">{{ ' ' }}<span class="aag-reply-result" :data-result="tagOf(entry.id).result.kind" data-testid="aag-reply-result">· {{ tagOf(entry.id).result.text }}</span></template>
        </p>
      </template>
      <template #actions>
        <button type="button" class="aag-btn" :aria-label="`Mark ${entry.name} read`" data-testid="aag-mark-read" @click="actions.markRead(entry.id)">Mark read</button>
        <button type="button" class="aag-btn" :aria-label="`Follow up on ${entry.name}`" :aria-expanded="!!followUps.editorOf('create', entry.id)" data-testid="aag-follow-up" @click="toggleFollowUp(entry, $event)">Follow up</button>
        <PortfolioIconButton icon="pane" primary data-aag-open :label="`Open in turn panel: ${entry.name}`" tooltip="Open in turn panel" data-testid="aag-open" @click="actions.open(entry, $event.currentTarget, 'unread')" />
      </template>
      <template #form>
        <AagFollowUpForm v-if="followUps.editorOf('create', entry.id)" :editor="followUps.editorOf('create', entry.id)" :name="entry.name" />
      </template>
    </AagRow>
  </AagSection>
</template>

<script setup>
import { computed } from 'vue'
import AagSection from './AagSection.vue'
import PortfolioIconButton from '@/components/portfolio/PortfolioIconButton.vue'
import AagRow from './AagRow.vue'
import AagFollowUpForm from './AagFollowUpForm.vue'
import AagAttentionNotice from './AagAttentionNotice.vue'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { useArrivalHighlight } from '@/composables/useArrivalHighlight'
import { useVanishFocus } from '@/composables/useVanishFocus'
import { useReplyTags } from '@/composables/useReplyTags'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { formatDuration } from '@/utils/portfolioLabels'
import { shorten, unreadHeadlineText } from '@/utils/atAGlance'

// Issue #2632 (AG2): the sessions to review, newest finish first. Issue #2633 (AG4): each row shows the headline of the latest
// finished turn (plain text, clamped; the full text is the DOM text and the title), else a neutral line.
const store = useAtAGlanceStore()
const uiStore = useUIStore()
const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const actions = useAtAGlanceActions()
const { now } = usePortfolioNow()
const status = computed(() => uiStore.appDataStatus)
const arrived = useArrivalHighlight(() => store.unread.map((e) => e.id), () => uiStore.appDataStatus === 'loaded')
const followUps = actions.followUps
// Issue #2636: a session whose Follow up form is open stays listed even if it stops being unread meanwhile (a new turn, viewed elsewhere).
const rows = computed(() => {
  const listed = new Set(store.unread.map((e) => e.id))
  const pinned = []
  for (const e of followUps.createEditors.value) {
    const session = sessionStore.sessions.get(e.id)
    if (session && !listed.has(e.id)) pinned.push({ id: e.id, kind: 'unread', session, name: (session.name || '').trim() || e.id, projectName: projectStore.projects.get(session.project_id)?.name || '', sinceMs: null })
  }
  return [...store.unread, ...pinned]
})
const { tagOf } = useReplyTags(() => rows.value.map((r) => r.id))
useVanishFocus({ sectionKind: 'unread', rowAttr: 'data-aag-row', keys: () => rows.value.map((r) => r.id) })
function toggleFollowUp(entry, event) {
  followUps.toggleEditor('create', entry.id, event.currentTarget, { what: headlineOf(entry), direction: 'you', who: '', dueChoice: 'none' })
}
const retry = () => usePollingStore().loadAppData()
const finishedText = (entry) => (entry.sinceMs === null ? 'Finished' : `Finished ${formatDuration(now.value - entry.sinceMs)} ago`)
const attentionOf = (entry) => store.attention.get(entry.id)
const headlineOf = (entry) => shorten(String(attentionOf(entry)?.unread?.headline?.text ?? '').trim())
const fallbackOf = (entry) => unreadHeadlineText(attentionOf(entry), store.attentionStatus)
</script>

<style>
.aag-headline { margin: 4px 0 0; font-size: 13px; color: var(--pf-text); overflow-wrap: anywhere; display: -webkit-box; overflow: hidden; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.aag-reply-tag { margin: 4px 0 0; font-size: 12px; color: var(--pf-text); overflow-wrap: anywhere; }
.aag-reply-result { font-weight: 600; }
.aag-headline-missing { color: var(--pf-muted); font-style: italic; }
</style>

