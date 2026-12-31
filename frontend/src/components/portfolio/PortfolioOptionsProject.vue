<template>
  <section class="pf-opt-section" aria-labelledby="pf-opt-project-h" data-testid="portfolio-options-project">
    <h3 id="pf-opt-project-h" class="pf-opt-h">Project</h3>
    <PortfolioProjectSelect :scope="filters.project.id.value || 'all'" />
  </section>
</template>

<script setup>
import PortfolioProjectSelect from './PortfolioProjectSelect.vue'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'

// Issue #2716: the project filter (one project or All) beside the other filters. Picking applies at once and keeps the panel open.
const filters = usePortfolioFiltersInject()
</script>

<style>
/* the list opens inline (the panel scrolls; an absolute popup would be clipped by it) */
.pf-options-panel .pf-select { width: 100%; }
.pf-options-panel .pf-select-trigger { width: 100%; }
.pf-options-panel .pf-select-list { position: static; width: auto; max-width: none; max-height: 240px; margin-top: 4px; box-shadow: none; }
</style>
