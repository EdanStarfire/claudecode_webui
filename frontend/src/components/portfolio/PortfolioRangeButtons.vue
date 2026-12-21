<template>
  <div v-if="tv" class="pf-tc-group" role="group" aria-label="Time range" data-testid="portfolio-range-group">
    <button
      v-for="key in RANGE_KEYS"
      :key="key"
      type="button"
      class="pf-tc-btn"
      :class="{ 'pf-tc-active': tv.activeRange.value === key }"
      :aria-pressed="tv.activeRange.value === key ? 'true' : 'false'"
      :aria-label="RANGE_LABEL[key]"
      :data-testid="`portfolio-range-${key}`"
      @click="tv.setRange(key)"
    >{{ key === 'all' ? 'All' : key }}</button>
  </div>
</template>

<script setup>
import { inject } from 'vue'
import { PORTFOLIO_TIME_VIEW } from '@/composables/usePortfolioTimeView'
import { RANGE_KEYS, RANGE_LABEL } from '@/utils/portfolioView'

// Issue #2440: the range buttons (extracted from PortfolioTimeControls), rendered in the control bar or,
// at <= 600 px, in the options panel. Styles (`.pf-tc-*`) live in PortfolioTimeControls.vue.
const tv = inject(PORTFOLIO_TIME_VIEW, null)
</script>
