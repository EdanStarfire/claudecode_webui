<template>
  <div class="pf-counts" role="group" aria-label="Filter by status" data-testid="portfolio-status-counts">
    <button
      v-for="f in STATUS_FILTERS"
      :key="f.key"
      type="button"
      class="pf-count"
      :class="{ 'pf-count-zero': !n(f.key), 'pf-count-on': filters.status.value === f.key }"
      :aria-pressed="filters.status.value === f.key ? 'true' : 'false'"
      :aria-label="`${f.label}, ${n(f.key)}`"
      :title="f.label"
      :data-testid="`portfolio-count-${f.key}`"
      @click="filters.setStatus(f.key)"
    >
      <PortfolioStatusDot :status="f.status" :unread="f.unread" aria-hidden="true" />
      <span class="pf-count-label" aria-hidden="true">{{ f.label }}</span>
      <span class="pf-count-n" aria-hidden="true">{{ n(f.key) }}</span>
    </button>
  </div>
</template>

<script setup>
import { STATUS_FILTERS } from '@/utils/portfolioFilter'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'
import PortfolioStatusDot from './PortfolioStatusDot.vue'

// Issue #2439 (P6): status counts of the scope as one-click filters. The counts ignore the active
// filter and search; one status at a time; a zero count is dimmed but still filters.
const props = defineProps({ counts: { type: Object, default: () => ({}) } })
const filters = usePortfolioFiltersInject()
const n = (key) => props.counts?.[key] ?? 0
</script>

<style scoped>
.pf-counts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.pf-count {
  min-height: 32px;
  min-width: 32px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 13px;
  cursor: pointer;
}
.pf-count-n { font-variant-numeric: tabular-nums; font-weight: 600; }
.pf-count-zero { opacity: 0.6; }
.pf-count-on { background: var(--pf-accent-btn); color: var(--pf-on-accent); border-color: var(--pf-accent-btn); opacity: 1; }
.pf-count:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
@media (max-width: 767.98px) {
  .pf-count-label { display: none; }
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-count { min-height: 44px; min-width: 44px; }
}
</style>
