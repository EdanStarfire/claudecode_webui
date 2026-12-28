<template>
  <AagSection
    kind="unread"
    title="Unread"
    description="Finished work to review. Nothing needs an immediate answer."
    empty-text="Nothing unread."
    :count="store.unread.length"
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
    <AagRow v-for="entry in store.unread" :key="entry.id" :entry="entry" :arrived="arrived.has(entry.id)">
      <template #meta>
        <span>{{ finishedText(entry) }}</span>
      </template>
      <template #detail>
        <p class="aag-headline" :class="{ 'aag-headline-missing': !headlineOf(entry) }" :title="headlineOf(entry) || undefined" data-testid="aag-headline">{{ headlineOf(entry) || fallbackOf(entry) }}</p>
      </template>
      <template #actions>
        <button type="button" class="aag-btn" :aria-label="`Mark ${entry.name} read`" data-testid="aag-mark-read" @click="actions.markRead(entry.id)">Mark read</button>
        <button type="button" class="aag-btn aag-btn-primary" data-aag-open :aria-label="`Open ${entry.name}`" data-testid="aag-open" @click="actions.open(entry, $event.currentTarget, 'unread')">Open</button>
      </template>
    </AagRow>
  </AagSection>
</template>

<script setup>
import { computed } from 'vue'
import AagSection from './AagSection.vue'
import AagRow from './AagRow.vue'
import AagAttentionNotice from './AagAttentionNotice.vue'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { useArrivalHighlight } from '@/composables/useArrivalHighlight'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { formatDuration } from '@/utils/portfolioLabels'
import { shorten, unreadHeadlineText } from '@/utils/atAGlance'

// Issue #2632 (AG2): the sessions to review, newest finish first. Issue #2633 (AG4): each row shows the headline of the latest
// finished turn (plain text, clamped; the full text is the DOM text and the title), else a neutral line.
const store = useAtAGlanceStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions()
const { now } = usePortfolioNow()
const status = computed(() => uiStore.appDataStatus)
const arrived = useArrivalHighlight(() => store.unread.map((e) => e.id), () => uiStore.appDataStatus === 'loaded')
const retry = () => usePollingStore().loadAppData()
const finishedText = (entry) => (entry.sinceMs === null ? 'Finished' : `Finished ${formatDuration(now.value - entry.sinceMs)} ago`)
const attentionOf = (entry) => store.attention.get(entry.id)
const headlineOf = (entry) => shorten(String(attentionOf(entry)?.unread?.headline?.text ?? '').trim())
const fallbackOf = (entry) => unreadHeadlineText(attentionOf(entry), store.attentionStatus)
</script>

<style>
.aag-headline { margin: 4px 0 0; font-size: 13px; color: var(--pf-text); overflow-wrap: anywhere; display: -webkit-box; overflow: hidden; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.aag-headline-missing { color: var(--pf-muted); font-style: italic; }
</style>

