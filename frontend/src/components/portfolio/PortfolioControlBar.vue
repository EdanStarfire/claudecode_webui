<template>
  <div class="pf-control-bar" :class="{ 'pf-control-compact': compact }" role="toolbar" aria-label="Timeline controls" data-testid="portfolio-control-bar">
    <div class="pf-bar-left">
      <PortfolioOptionsMenu :counts="counts" />
      <PortfolioBarSummary v-if="compact" :counts="counts" :total="total" />
      <template v-else>
        <PortfolioStatusCounts :counts="counts" />
        <PortfolioScopeSummary :grouping-label="groupingLabel" />
      </template>
    </div>
    <PortfolioTimeControls />
  </div>
</template>

<script setup>
import PortfolioTimeControls from './PortfolioTimeControls.vue'
import PortfolioOptionsMenu from './PortfolioOptionsMenu.vue'
import PortfolioStatusCounts from './PortfolioStatusCounts.vue'
import PortfolioScopeSummary from './PortfolioScopeSummary.vue'
import PortfolioBarSummary from './PortfolioBarSummary.vue'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'

// Issue #2438 (P5) / #2439 (P6): the control area under the scope bar. Left cluster (first in DOM, so
// the tab order is options, counts, summary, then the time controls) grows to fill the row; the time
// controls (display: contents, so their groups are items of this bar) end it on the right.
// Issue #2612: below 768 px the bar is ONE row (options, selection chips or "All sessions · N", zoom); the state chips live in the options panel.
const compact = usePortfolioCompact()
defineProps({
  counts: { type: Object, default: () => ({}) },
  total: { type: Number, default: 0 },
  groupingLabel: { type: String, default: 'by project' },
})
</script>

<style scoped>
.pf-control-bar {
  position: relative; /* anchors the options panel */
  min-height: 48px;
  box-sizing: border-box;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end; /* the time controls (display: contents) sit at the right, wrapping right-aligned */
  gap: 4px 8px;
  padding: 8px 12px;
  background: var(--pf-bg);
  border-bottom: 1px solid var(--pf-line);
}
.pf-bar-left {
  flex: 1 1 280px;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
/* Issue #2612: one row, about 48 px */
.pf-control-compact { flex-wrap: nowrap; padding: 6px 8px; gap: 6px; }
.pf-control-compact .pf-bar-left { flex: 1 1 0; flex-wrap: nowrap; gap: 6px; }
</style>
