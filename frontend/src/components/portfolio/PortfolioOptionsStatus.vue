<template>
  <section class="pf-opt-section" aria-labelledby="pf-opt-status-h" data-testid="portfolio-options-status">
    <h3 id="pf-opt-status-h" class="pf-opt-h pf-opt-h-row">
      Status
      <button v-if="compact && filters.status.value" type="button" class="pf-opt-btn pf-opt-mini" data-testid="portfolio-status-clear" @click="filters.setStatus(null)">Clear filter</button>
    </h3>
    <ul class="pf-opt-list pf-opt-pills">
      <li v-if="!compact">
        <button
          type="button"
          class="pf-opt-item"
          :class="{ 'pf-opt-on': !filters.status.value }"
          :aria-pressed="!filters.status.value ? 'true' : 'false'"
          data-testid="portfolio-status-all"
          @click="filters.setStatus(null)"
        >All</button>
      </li>
      <li v-for="f in STATUS_FILTERS" :key="f.key">
        <button
          type="button"
          class="pf-opt-item"
          :class="{ 'pf-opt-on': filters.status.value === f.key, 'pf-opt-zero': !(counts?.[f.key] ?? 0) }"
          :aria-label="compact && f.key === 'quiet' ? `${f.label}, ${counts?.[f.key] ?? 0}` : null"
          :aria-pressed="filters.status.value === f.key ? 'true' : 'false'"
          :data-testid="`portfolio-status-${f.key}`"
          @click="select(f.key)"
        >
          <PortfolioStatusDot :status="f.status" :unread="f.unread" />
          <span class="pf-opt-item-label">{{ compact && f.key === 'quiet' ? 'Quiet 5d+' : f.label }}</span>
          <span class="pf-opt-item-n">{{ counts?.[f.key] ?? 0 }}</span>
        </button>
      </li>
    </ul>
    <button v-if="!compact" type="button" class="pf-opt-btn pf-opt-clear-all" :disabled="!filters.active.value" data-testid="portfolio-clear-all" @click="filters.clear()">Clear all</button>
  </section>
</template>

<script setup>
import { STATUS_FILTERS } from '@/utils/portfolioFilter'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'
import PortfolioStatusDot from './PortfolioStatusDot.vue'

// Issue #2439: the Status list mirrors the bar (same table, same counts). Selecting keeps the panel
// open; selecting the active status again clears it (same toggle as the bar).
defineProps({ counts: { type: Object, default: () => ({}) } })
const filters = usePortfolioFiltersInject()
// Issue #2612: phones: a two-column pill grid (zero counts dimmed, still selectable); the All pill and Clear all give way to "Clear filter" in the header.
const compact = usePortfolioCompact()
const select = (key) => filters.setStatus(key)
</script>
