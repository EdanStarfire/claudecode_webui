<template>
  <section v-if="narrow" class="pf-opt-section" aria-labelledby="pf-opt-range-h" data-testid="portfolio-options-time-range">
    <h3 id="pf-opt-range-h" class="pf-opt-h">Time range</h3>
    <PortfolioRangeButtons />
  </section>
</template>

<script setup>
import { usePortfolioNarrowBar } from '@/composables/usePortfolioNarrowBar'
import PortfolioRangeButtons from './PortfolioRangeButtons.vue'

// Issue #2440: phone only (<= 600 px); the bar then shows range text, Now and zoom only.
const narrow = usePortfolioNarrowBar()
</script>
