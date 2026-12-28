<template>
  <AagSection
    kind="blocking"
    title="Blocking"
    description="Sessions stuck on you: waiting for an answer, or in error."
    empty-text="Nothing is blocked."
    :count="store.blocking.length"
    :status="status"
    @retry="retry"
  >
    <AagRow v-for="entry in store.blocking" :key="entry.id" :entry="entry">
      <template #meta>
        <span class="aag-state">{{ entry.kind === 'prompt' ? 'Waiting for your answer' : 'Error' }}</span>
      </template>
      <template #detail>
        <p v-if="entry.errorText" class="aag-row-error" :title="entry.errorText" data-testid="aag-error-text">{{ shorten(entry.errorText) }}</p>
        <p v-if="actions.restartErrors.value.get(entry.id)" class="aag-row-error" role="status" data-testid="aag-restart-error">
          Restart failed: {{ shorten(actions.restartErrors.value.get(entry.id)) }}
        </p>
      </template>
      <template #actions>
        <button
          v-if="entry.kind === 'error'"
          type="button"
          class="aag-btn"
          :disabled="actions.busyIds.value.has(entry.id)"
          :aria-label="`Restart ${entry.name}`"
          data-testid="aag-restart"
          @click="actions.restart(entry.id)"
        >{{ actions.busyIds.value.has(entry.id) ? 'Restarting…' : 'Restart' }}</button>
        <button type="button" class="aag-btn aag-btn-primary" data-aag-open :aria-label="`Open ${entry.name}`" data-testid="aag-open" @click="actions.open(entry, $event.currentTarget, 'blocking')">Open</button>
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
import { shorten } from '@/utils/atAGlance'

// Issue #2632 (AG2): paused (prompt open) and errored sessions, prompts first. Kind, summary and waiting time come with AG4.
const store = useAtAGlanceStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions()
const status = computed(() => uiStore.appDataStatus)
const retry = () => usePollingStore().loadAppData()
</script>
