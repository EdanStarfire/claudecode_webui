<template>
  <section v-if="filters.groupOptions.value.length" class="pf-opt-section" aria-labelledby="pf-opt-groups-h" data-testid="portfolio-options-groups">
    <h3 id="pf-opt-groups-h" class="pf-opt-h">Custom group</h3>
    <ul class="pf-opt-list pf-opt-pills">
      <li v-for="o in filters.groupOptions.value" :key="o.key">
        <button
          type="button"
          class="pf-opt-item"
          :class="{ 'pf-opt-on': filters.groups.value.has(o.key) }"
          :aria-pressed="filters.groups.value.has(o.key) ? 'true' : 'false'"
          :title="o.label"
          :data-testid="`portfolio-group-${o.key}`"
          @click="filters.toggleGroup(o.key)"
        >
          <span class="pf-opt-item-label">{{ o.label }}</span>
        </button>
      </li>
    </ul>
    <button type="button" class="pf-opt-btn pf-opt-clear-all" :disabled="!filters.groups.value.size" data-testid="portfolio-groups-clear" @click="filters.clearGroups()">Clear groups</button>
  </section>
</template>

<script setup>
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'

// Issue #2507: multi-select custom-group filter. One toggle per (project, group) pair plus each project's
// Unassigned (groups are per project, as in the overview); hidden when no project in scope has groups.
// Combines (AND) with search and status; selecting keeps the panel open.
const filters = usePortfolioFiltersInject()
</script>
