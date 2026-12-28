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
    <AagRow v-for="entry in store.unread" :key="entry.id" :entry="entry" :arrived="arrived.has(entry.id)">
      <template #meta>
        <span>{{ finishedText(entry) }}</span>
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
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { useArrivalHighlight } from '@/composables/useArrivalHighlight'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { formatDuration } from '@/utils/portfolioLabels'

// Issue #2632 (AG2): the sessions to review, newest finish first. The headline line is added by AG4 (a `detail` slot like Blocking's).
const store = useAtAGlanceStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions()
const { now } = usePortfolioNow()
const status = computed(() => uiStore.appDataStatus)
const arrived = useArrivalHighlight(() => store.unread.map((e) => e.id), () => uiStore.appDataStatus === 'loaded')
const retry = () => usePollingStore().loadAppData()
const finishedText = (entry) => (entry.sinceMs === null ? 'Finished' : `Finished ${formatDuration(now.value - entry.sinceMs)} ago`)
</script>
