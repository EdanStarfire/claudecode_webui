<template>
  <div class="pf-summary" :class="{ 'pf-summary-groups': !!parts.groups || !!parts.global }" data-testid="portfolio-scope-summary">
    <span>{{ parts.grouping }}</span>
    <span v-if="parts.search" :title="parts.searchFull">· “{{ parts.search }}”</span>
    <span v-if="parts.status">· {{ parts.status }}</span>
    <span v-if="parts.groups" :title="parts.groupsFull" data-testid="portfolio-summary-groups">· {{ parts.groups }}</span>
    <span v-if="parts.global" :title="parts.globalFull" data-testid="portfolio-summary-global">· {{ parts.global }}</span>
    <span v-if="parts.flat">· flat while filtering</span>
    <button v-if="filters.active.value" type="button" class="pf-summary-clear" data-testid="portfolio-summary-clear" @click="filters.clear()">Clear</button>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { scopeSummaryParts } from '@/utils/portfolioFilter'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'

// Issue #2439: one quiet line (grouping, search term, status, "flat while filtering", Clear). Hidden
// <= 767 px (the panel and the empty state carry the same facts) unless custom groups are selected (#2507). No role=status: typing in the search
// would announce every keystroke.
const props = defineProps({ groupingLabel: { type: String, default: 'by project' } })
const filters = usePortfolioFiltersInject()
const parts = computed(() =>
  scopeSummaryParts({ groupingLabel: props.groupingLabel, query: filters.query.value, status: filters.status.value, groupLabels: filters.groupLabels.value, globalLabels: filters.globalLabels.value })
)
</script>

<style scoped>
.pf-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; font-size: 12px; color: var(--pf-muted); }
.pf-summary-clear {
  min-height: 32px;
  padding: 0 6px;
  border: 0;
  background: transparent;
  color: var(--pf-accent);
  text-decoration: underline;
  cursor: pointer;
}
.pf-summary-clear:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
/* Issue #2507: with custom groups selected the line stays on phones (reason + one-tap Clear) */
@media (max-width: 767.98px) { .pf-summary:not(.pf-summary-groups) { display: none; } }
</style>
