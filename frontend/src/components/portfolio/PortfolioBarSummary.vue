<template>
  <div class="pf-bsum" data-testid="portfolio-bar-summary">
    <template v-if="filters.active.value">
      <button
        v-if="filters.project.id.value"
        type="button"
        class="pf-bchip"
        :aria-label="`Project: ${filters.project.name.value}. Clear`"
        :title="filters.project.name.value"
        data-testid="portfolio-bar-project-chip"
        @click="filters.project.set(null)"
      >
        <span class="pf-bchip-text" aria-hidden="true">{{ filters.project.name.value }}</span>
        <span class="pf-bchip-x" aria-hidden="true">&times;</span>
      </button>
      <button
        v-if="status"
        type="button"
        class="pf-bchip"
        :aria-label="`Status filter: ${status.label}, ${n(status.key)} sessions. Clear`"
        data-testid="portfolio-bar-status-chip"
        @click="filters.setStatus(null)"
      >
        <PortfolioStatusDot :status="status.status" :unread="status.unread" aria-hidden="true" />
        <span aria-hidden="true">{{ shortLabel(status) }} {{ n(status.key) }}</span>
        <span class="pf-bchip-x" aria-hidden="true">&times;</span>
      </button>
      <button
        v-if="query"
        type="button"
        class="pf-bchip"
        :aria-label="`Search: ${query}. Clear`"
        data-testid="portfolio-bar-search-chip"
        @click="filters.setQuery('')"
      >
        <span class="pf-bchip-text" aria-hidden="true">&ldquo;{{ query }}&rdquo;</span>
        <span class="pf-bchip-x" aria-hidden="true">&times;</span>
      </button>
      <button
        v-if="filters.globalGroups.value.size"
        type="button"
        class="pf-bchip"
        :aria-label="`Global groups: ${filters.globalLabels.value.join(', ')}. Clear`"
        data-testid="portfolio-bar-global-chip"
        @click="filters.clearGlobalGroups()"
      >
        <span class="pf-bchip-text" aria-hidden="true">{{ filters.globalLabels.value.join(', ') }}</span>
        <span class="pf-bchip-x" aria-hidden="true">&times;</span>
      </button>
    </template>
    <span v-else class="pf-bsum-all" data-testid="portfolio-bar-all">All sessions &middot; {{ total }}</span>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { STATUS_FILTERS } from '@/utils/portfolioFilter'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'
import PortfolioStatusDot from './PortfolioStatusDot.vue'

// Issue #2612: the phone control bar shows only the selection: removable chips for the active project (#2716), status, search text and global group filters
// (they scroll sideways, never wrap), or a quiet "All sessions · N". Every state, zero-count ones included, is chosen in the options panel.
const props = defineProps({ counts: { type: Object, default: () => ({}) }, total: { type: Number, default: 0 } })
const filters = usePortfolioFiltersInject()
const status = computed(() => STATUS_FILTERS.find((f) => f.key === filters.status.value) || null)
const query = computed(() => filters.query.value.trim())
const n = (key) => props.counts?.[key] ?? 0
const shortLabel = (f) => (f.key === 'quiet' ? 'Quiet 5d+' : f.label)
</script>

<style scoped>
.pf-bsum { flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 5px; overflow-x: auto; scrollbar-width: none; }
.pf-bsum::-webkit-scrollbar { display: none; }
.pf-bsum-all { padding: 0 4px; font-size: 13px; color: var(--pf-muted); white-space: nowrap; }
.pf-bchip {
  position: relative;
  flex: 0 1 auto; /* shrinks with the row: the name is cut, the × stays visible */
  min-width: 0;
  max-width: 100%;
  height: 32px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 7px;
  border: 1px solid var(--pf-accent);
  border-radius: 6px;
  background: var(--pf-accent-soft);
  color: var(--pf-text);
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
}
.pf-bchip-text { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.pf-bchip-x { flex: none; color: var(--pf-muted); font-size: 15px; line-height: 1; }
.pf-bchip:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
/* 44 px hit area through a transparent ::before; the 48 px bar does not grow */
@media (pointer: coarse) { .pf-bchip::before { content: ''; position: absolute; inset: -6px -2px; } }
</style>
