<template>
  <div class="aag-digest" role="group" aria-label="Last 24 hours" data-testid="aag-digest">
    <h2 class="aag-digest-title">Last 24 hours</h2>
    <p v-if="status === 'failed'" class="aag-digest-note" data-testid="aag-digest-unavailable">The numbers are unavailable.</p>
    <p v-else-if="status === 'loading'" class="aag-digest-note" data-testid="aag-digest-loading">Loading…</p>
    <template v-else>
      <ul class="aag-digest-list">
        <li v-for="item in items" :key="item.key" class="aag-digest-item" :data-testid="`aag-digest-${item.key}`">
          <span class="aag-digest-num">{{ item.value }}</span>
          <span class="aag-digest-label">{{ item.label }}</span>
        </li>
      </ul>
      <p v-if="!digest.turns_to_review_complete" class="aag-digest-note" data-testid="aag-digest-incomplete">
        Turns to review is incomplete: it is counted from the upgrade on and is complete after 24 hours.
      </p>
    </template>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useAagDigest } from '@/composables/useAagDigest'
import { formatCost } from '@/utils/analytics'

// Issue #2639 (AG11): one line of counts for the last 24 hours (plain text, not links, no effect on the badge). Each number and
// its label are one list item, so they are read together; the numbers update silently (no live region).
const { digest, status } = useAagDigest()

const plural = (n, one, many) => (n === 1 ? one : many)

const spend = computed(() => {
  const s = digest.value?.spend
  if (!s) return { value: 'not available', label: 'spend' }
  if (s.usd == null) return { value: 'not available', label: 'spend (no turn has a known cost)' }
  const missing = s.turns_without_cost || 0
  return {
    value: formatCost(s.usd),
    label: missing ? `spend (${missing} ${plural(missing, 'turn', 'turns')} without a known cost)` : 'spend',
  }
})

const items = computed(() => {
  const d = digest.value
  if (!d) return []
  return [
    { key: 'turns', value: d.turns_to_review, label: `${plural(d.turns_to_review, 'turn', 'turns')} to review` },
    { key: 'waited', value: d.sessions_waited, label: `${plural(d.sessions_waited, 'session', 'sessions')} waited on you` },
    { key: 'errors', value: d.errors, label: plural(d.errors, 'error', 'errors') },
    { key: 'due', value: d.followups_due, label: `${plural(d.followups_due, 'follow-up', 'follow-ups')} came due` },
    { key: 'asks', value: d.new_asks, label: `new ${plural(d.new_asks, 'ask', 'asks')} from agents` },
    { key: 'spend', value: spend.value.value, label: spend.value.label },
  ]
})
</script>

<style scoped>
.aag-digest {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 16px;
  margin: 0 0 12px;
  padding: 8px 12px;
  background: var(--pf-card);
  border: 1px solid var(--pf-line);
  border-radius: 8px;
  color: var(--pf-text);
  min-width: 0;
}
.aag-digest-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--pf-muted); }
.aag-digest-list { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 16px; min-width: 0; }
.aag-digest-item { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; }
.aag-digest-num { font-size: 16px; font-weight: 600; }
.aag-digest-label { font-size: 12px; color: var(--pf-muted); }
.aag-digest-note { flex: 1 0 100%; margin: 0; font-size: 12px; color: var(--pf-muted); overflow-wrap: anywhere; }
.aag-digest-title + .aag-digest-note { flex: 1 1 auto; }
</style>
