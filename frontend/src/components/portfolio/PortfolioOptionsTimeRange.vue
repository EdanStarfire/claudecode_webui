<template>
  <section v-if="narrow" class="pf-opt-section" aria-labelledby="pf-opt-range-h" data-testid="portfolio-options-time-range">
    <h3 id="pf-opt-range-h" class="pf-opt-h pf-opt-h-sr">Time range</h3>
    <div class="pf-opt-row"><span class="pf-opt-rowl" aria-hidden="true">Range</span><PortfolioRangeButtons class="pf-opt-segbtns" /></div>
  </section>
</template>

<script setup>
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'
import PortfolioRangeButtons from './PortfolioRangeButtons.vue'

// Issue #2440: phone only (< 768 px, issue #2612); the bar then shows the range key, Now and zoom only.
const narrow = usePortfolioCompact()
</script>
