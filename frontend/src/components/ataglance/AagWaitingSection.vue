<template>
  <AagSection
    kind="waiting"
    title="Waiting on others"
    description="Items you are waiting on, whose check-in date has arrived."
    empty-text="Nobody is overdue to answer."
    :count="lists.waiting.length"
    :status="status"
    @retry="retry"
  >
    <AagFollowUpRow v-for="f in lists.waiting" :key="f.followup_id" :followup="f" />
    <template #after>
      <div v-if="snoozed.length" class="aag-fu-snoozed-block" data-testid="aag-snoozed">
        <h3 class="aag-fu-subtitle">Snoozed ({{ snoozed.length }})</h3>
        <ul class="aag-list">
          <AagFollowUpRow v-for="f in snoozed" :key="f.followup_id" :followup="f" />
        </ul>
      </div>
      <AagFollowUpDisclosure v-if="notDue.length" name="not-due" title="Not due yet" :count="notDue.length">
        <AagFollowUpRow v-for="f in notDue" :key="f.followup_id" :followup="f" />
      </AagFollowUpDisclosure>
      <AagFollowUpDisclosure v-if="lists.ignoredOthers.length" name="ignored" title="Ignored but updated" :count="lists.ignoredOthers.length">
        <AagFollowUpRow v-for="f in lists.ignoredOthers" :key="f.followup_id" :followup="f" />
      </AagFollowUpDisclosure>
    </template>
  </AagSection>
</template>

<script setup>
import { computed, onMounted, watch } from 'vue'
import AagSection from './AagSection.vue'
import AagFollowUpRow from './AagFollowUpRow.vue'
import AagFollowUpDisclosure from './AagFollowUpDisclosure.vue'
import { useFollowUpsStore } from '@/stores/followups'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'

// Issue #2636 (AG8): open `others` follow-ups whose check-in date is today or earlier (most overdue first). Snoozed ones stay visible (dimmed, with their return date); later
// ones are under "Not due yet"; ignored items the agent updated since are under "Ignored but updated". Not part of the badge.
const store = useFollowUpsStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions().followUps
const lists = computed(() => store.lists(actions.today.value))
const snoozed = computed(() => lists.value.notDue.filter((f) => f.status === 'snoozed'))
const notDue = computed(() => lists.value.notDue.filter((f) => f.status !== 'snoozed'))
const status = computed(() => {
  if (uiStore.appDataStatus !== 'loaded') return uiStore.appDataStatus
  return store.status === 'failed' ? 'failed' : store.status === 'loaded' ? 'loaded' : 'loading'
})
const retry = () => (uiStore.appDataStatus === 'loaded' ? store.fetchFollowups() : usePollingStore().loadAppData())
// While the app data loads, `loadAppData` fetches the follow-ups itself (one request on a cold load).
// The same call once the app data is there covers a follow-up fetch that did not happen with it.
const loadIfIdle = () => { if (uiStore.appDataStatus !== 'loading') store.ensureLoaded() }
onMounted(loadIfIdle)
watch(() => uiStore.appDataStatus, loadIfIdle)
</script>
