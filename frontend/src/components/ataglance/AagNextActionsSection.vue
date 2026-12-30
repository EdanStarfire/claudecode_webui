<template>
  <AagSection
    kind="next-actions"
    title="Your next actions"
    description="Follow-ups for you, overdue first. Agents add items here when they need something from you."
    empty-text="No next actions."
    :count="lists.next.length + lists.undelivered.length + orphans.length"
    :status="status"
    @retry="retry"
  >
    <AagFollowUpRow v-for="f in orphans" :key="`orphan-${f.followup_id}`" :followup="f" />
    <AagFollowUpRow v-for="f in lists.undelivered" :key="`undelivered-${f.followup_id}`" :followup="f" />
    <AagFollowUpRow v-for="f in lists.next" :key="f.followup_id" :followup="f" />
    <template #after>
      <div v-if="lists.snoozed.length" class="aag-fu-snoozed-block" data-testid="aag-snoozed">
        <h3 class="aag-fu-subtitle">Snoozed ({{ lists.snoozed.length }})</h3>
        <ul class="aag-list">
          <AagFollowUpRow v-for="f in lists.snoozed" :key="f.followup_id" :followup="f" />
        </ul>
      </div>
      <AagFollowUpDisclosure v-if="lists.ignoredYou.length" name="ignored" title="Ignored but updated" :count="lists.ignoredYou.length">
        <AagFollowUpRow v-for="f in lists.ignoredYou" :key="f.followup_id" :followup="f" />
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

// Issue #2637: replied items stay in their row; a closed item whose reply never arrived, and an item that left the list while its
// reply was being written, are listed first.
// Issue #2636 (AG8): open follow-ups with direction `you` (from agents and from the owner), then Snoozed and Ignored-but-updated.
// Not part of the navigation badge. A failed or loading load is never shown as "no next actions".
const store = useFollowUpsStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions().followUps
const lists = computed(() => store.lists(actions.today.value))
const orphans = computed(() => actions.orphans.value)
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
