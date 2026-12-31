<template>
  <div class="pf-summary" :class="{ 'pf-summary-groups': !!parts.global }" data-testid="portfolio-scope-summary">
    <span>{{ parts.grouping }}</span>
    <span v-if="filters.project.id.value" class="pf-summary-project" :title="filters.project.name.value" data-testid="portfolio-summary-project">· Project: {{ shortName }}<button
      type="button"
      class="pf-summary-clear pf-summary-project-x"
      :aria-label="`Remove project filter: ${filters.project.name.value}`"
      data-testid="portfolio-summary-project-clear"
      @click="filters.project.set(null)"
    >&times;</button></span>
    <span v-if="parts.search" :title="parts.searchFull">· “{{ parts.search }}”</span>
    <span v-if="parts.status">· {{ parts.status }}</span>
    <span v-if="parts.global" :title="parts.globalFull" data-testid="portfolio-summary-global">· {{ parts.global }}</span>
    <span v-if="parts.flat">· flat while filtering</span>
    <button v-if="filters.active.value" type="button" class="pf-summary-clear" data-testid="portfolio-summary-clear" @click="filters.clear()">Clear</button>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { scopeSummaryParts, truncateQuery } from '@/utils/portfolioFilter'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'

// Issue #2439: one quiet line (grouping, project, search term, status, "flat while filtering", Clear). Hidden
// <= 767 px (the panel and the empty state carry the same facts) unless global groups are selected. No role=status: typing in the search
// would announce every keystroke.
const props = defineProps({ groupingLabel: { type: String, default: 'by project' } })
const filters = usePortfolioFiltersInject()
const shortName = computed(() => truncateQuery(filters.project.name.value))
const parts = computed(() =>
  scopeSummaryParts({ groupingLabel: props.groupingLabel, query: filters.query.value, status: filters.status.value, globalLabels: filters.globalLabels.value })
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
.pf-summary-project { display: inline-flex; align-items: center; }
.pf-summary-project-x { text-decoration: none; font-size: 15px; line-height: 1; }
/* With global groups selected the line stays on phones (reason + one-tap Clear) */
@media (max-width: 767.98px) { .pf-summary:not(.pf-summary-groups) { display: none; } }
</style>
