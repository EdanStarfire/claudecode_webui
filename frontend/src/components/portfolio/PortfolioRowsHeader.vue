<template>
  <div
    class="pf-row pf-header-row"
    role="row"
    data-testid="portfolio-rows-header"
    :data-selected="selection.active && selection.isSelected('header') ? 'true' : null"
  >
    <div class="pf-cell pf-cell-name" role="columnheader">Session</div>
    <div class="pf-cell pf-cell-track" role="presentation"><PortfolioTrackAxis /></div>
    <div class="pf-cell pf-cell-activity" role="columnheader"><span class="pf-hide-phone">Last activity</span><span class="pf-show-phone">Activity</span></div>
  </div>
</template>

<script setup>
import { usePortfolioSelection } from '@/composables/usePortfolioSelection'
import PortfolioTrackAxis from './PortfolioTrackAxis.vue'

// Issue #2429: sticky column header. Selection-aware hook only (P9 adds the checkbox).
const selection = usePortfolioSelection()
</script>

<style scoped>
.pf-header-row {
  height: 28px;
  background: var(--pf-header);
  border-bottom: 1px solid var(--pf-line);
  font-size: 12px;
  font-weight: 600;
  color: var(--pf-muted);
}
.pf-cell-name,
.pf-cell-activity { background: var(--pf-header); white-space: nowrap; }
@media (max-width: 767.98px) {
  .pf-hide-phone { display: none; }
}
@media (min-width: 768px) {
  .pf-show-phone { display: none; }
}
</style>
