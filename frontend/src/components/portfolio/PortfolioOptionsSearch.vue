<template>
  <section class="pf-opt-section" aria-labelledby="pf-opt-search-h" data-testid="portfolio-options-search">
    <h3 id="pf-opt-search-h" class="pf-opt-h pf-opt-h-sr">Search</h3>
    <div class="pf-opt-search-row">
      <input
        type="text"
        class="pf-opt-input"
        aria-label="Search sessions"
        placeholder="Name, role or project"
        autocomplete="off"
        :maxlength="QUERY_MAX"
        :value="filters.query.value"
        data-testid="portfolio-search-input"
        @input="filters.setQuery($event.target.value)"
      >
      <button
        v-if="filters.query.value"
        type="button"
        class="pf-opt-btn"
        aria-label="Clear search"
        data-testid="portfolio-search-clear"
        @click="filters.setQuery('')"
      >&times;</button>
    </div>
    <p v-if="filters.active.value" class="pf-opt-matches" role="status" data-testid="portfolio-search-matches">{{ matchText }}</p>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { QUERY_MAX } from '@/utils/portfolioFilter'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'

// Issue #2439: live search (type=text, so there is no native Esc-clears-the-field), matched on name,
// role and project name.
const filters = usePortfolioFiltersInject()
const matchText = computed(() => {
  const n = filters.matches.value.shown
  return n === 0 ? 'No sessions match' : `${n} ${n === 1 ? 'session matches' : 'sessions match'}`
})
</script>
