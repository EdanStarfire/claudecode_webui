<template>
  <section v-if="filters.globalOptions.value.length" class="pf-opt-section" aria-labelledby="pf-opt-ggf-h" data-testid="portfolio-options-global-filter">
    <h3 id="pf-opt-ggf-h" class="pf-opt-h">Global group</h3>
    <ul class="pf-opt-list pf-opt-pills">
      <li v-for="o in filters.globalOptions.value" :key="o.key">
        <button
          type="button"
          class="pf-opt-item"
          :class="{ 'pf-opt-on': filters.globalGroups.value.has(o.key) }"
          :aria-pressed="filters.globalGroups.value.has(o.key) ? 'true' : 'false'"
          :title="o.label"
          :data-testid="`portfolio-global-filter-${o.key}`"
          @click="filters.toggleGlobalGroup(o.key)"
        >
          <span class="pf-opt-item-label">{{ o.label }}</span>
        </button>
      </li>
    </ul>
    <button type="button" class="pf-opt-btn pf-opt-clear-all" :disabled="!filters.globalGroups.value.size" data-testid="portfolio-global-groups-clear" @click="filters.clearGlobalGroups()">Clear groups</button>
  </section>
</template>

<script setup>
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'

// Issue #2553: multi-select global group filter. One toggle per group offered for the scope (every group under All,
// only the ones with members in a single project scope) plus "No global group"; hidden while no global group exists.
// OR within the section, AND with search, status and the custom group section; selecting keeps the panel open.
const filters = usePortfolioFiltersInject()
</script>
