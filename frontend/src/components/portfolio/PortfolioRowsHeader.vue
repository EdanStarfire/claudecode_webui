<template>
  <div
    class="pf-row pf-header-row"
    role="row"
    aria-rowindex="1"
    data-testid="portfolio-rows-header"
    :data-selected="selection.active && selection.isSelected('header') ? 'true' : null"
  >
    <div class="pf-cell pf-cell-name" role="columnheader">
      <label v-if="selection.active" class="pf-check" data-pf-no-open>
        <input
          type="checkbox"
          :checked="check === 'all'"
          :indeterminate="check === 'some'"
          :disabled="selection.model.shownIds.length === 0"
          aria-label="Select all shown"
          data-testid="portfolio-header-check"
          :data-check-state="check"
          @click="onCheck"
        >
      </label>
      Session
      <PortfolioNameResizer />
    </div>
    <div class="pf-cell pf-cell-track" role="presentation"><PortfolioTrackAxis /></div>
    <div class="pf-cell pf-cell-activity" role="columnheader"><span class="pf-hide-phone">Last activity</span><span class="pf-show-phone">Activity</span></div>
  </div>
</template>

<script setup>
import { computed, nextTick } from 'vue'
import { usePortfolioSelection } from '@/composables/usePortfolioSelection'
import PortfolioTrackAxis from './PortfolioTrackAxis.vue'
import PortfolioNameResizer from './PortfolioNameResizer.vue'

// Issue #2429: sticky column header. Issue #2458: in select mode it carries the tri-state "Select all shown"
// checkbox (every shown session, collapsed ones included).
const selection = usePortfolioSelection()
const check = computed(() => selection.stateOf('header'))
function onCheck(e) {
  const el = e.target
  selection.toggleGroup('header')
  nextTick(() => { el.checked = check.value === 'all'; el.indeterminate = check.value === 'some' })
}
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
