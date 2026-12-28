<template>
  <section class="pf-opt-section" aria-labelledby="pf-opt-view-h" data-testid="portfolio-options-view">
    <h3 id="pf-opt-view-h" class="pf-opt-h pf-opt-h-row">
      View
      <span v-if="compact" class="pf-opt-hsp">
        <button type="button" class="pf-opt-btn pf-opt-mini" aria-label="Collapse all" data-testid="portfolio-collapse-all" @click="collapse.collapseAll(options.grouping.value)">Collapse all</button>
        <button type="button" class="pf-opt-btn pf-opt-mini" aria-label="Expand all" data-testid="portfolio-expand-all" @click="collapse.expandAll(options.grouping.value)">Expand all</button>
      </span>
    </h3>
    <template v-if="compact">
      <div class="pf-opt-row">
        <label class="pf-opt-rowl" for="pf-view-group-sel">Group</label>
        <select id="pf-view-group-sel" class="pf-opt-select" :value="options.grouping.value" data-testid="portfolio-view-group-select" @change="options.setGrouping($event.target.value)">
          <option v-for="o in groups[0].options" :key="o.key" :value="o.key">{{ o.label }}</option>
        </select>
      </div>
      <div class="pf-opt-row" data-testid="portfolio-view-sort">
        <label class="pf-opt-rowl" for="pf-view-sort-sel">Sort</label>
        <select id="pf-view-sort-sel" class="pf-opt-select" :value="options.sort.value" data-testid="portfolio-view-sort-select" @change="options.setSort($event.target.value)">
          <option v-for="o in groups[1].options" :key="o.key" :value="o.key">{{ o.label }} ({{ o.hint }})</option>
        </select>
        <button
          type="button"
          class="pf-opt-btn pf-opt-dirbtn"
          :class="{ 'pf-opt-dir-on': options.sortReversed.value }"
          :aria-pressed="options.sortReversed.value"
          :aria-label="`Sort direction: ${directionLabel}. Activate to reverse.`"
          :title="directionLabel"
          data-testid="portfolio-sort-direction"
          @click="options.setSortDir(options.sortReversed.value ? 'default' : 'reverse')"
        ><span aria-hidden="true">{{ options.sortReversed.value ? '↑' : '↓' }}</span></button>
      </div>
      <div class="pf-opt-row">
        <span id="pf-view-density-l" class="pf-opt-rowl">Density</span>
        <div class="pf-opt-segbtns" role="group" aria-labelledby="pf-view-density-l" data-testid="portfolio-view-density">
          <button
            v-for="o in groups[2].options"
            :key="o.key"
            type="button"
            class="pf-opt-segbtn"
            :aria-pressed="options.density.value === o.key ? 'true' : 'false'"
            :data-testid="`portfolio-view-density-${o.key}`"
            @click="options.setDensity(o.key)"
          >{{ o.label }}</button>
        </div>
      </div>
    </template>
    <template v-else>
    <div v-for="g in groups" :key="g.name" class="pf-opt-radios">
      <span :id="`pf-opt-${g.name}-h`" class="pf-opt-sub">{{ g.title }}</span>
      <div role="radiogroup" :aria-labelledby="`pf-opt-${g.name}-h`" class="pf-opt-seg" :data-testid="`portfolio-view-${g.name}`">
        <label v-for="o in g.options" :key="o.key" class="pf-opt-radio" :class="{ 'pf-opt-radio-on': g.value.value === o.key }">
          <input
            type="radio"
            :name="`pf-view-${g.name}`"
            :value="o.key"
            :checked="g.value.value === o.key"
            :data-testid="`portfolio-view-${g.name}-${o.key}`"
            @change="g.set(o.key)"
          >
          <span class="pf-opt-radio-label">{{ o.label }}</span>
          <span v-if="o.hint" class="pf-opt-radio-hint">{{ o.hint }}</span>
        </label>
      </div>
      <button
        v-if="g.name === 'sort'"
        type="button"
        class="pf-opt-btn pf-opt-dir"
        :class="{ 'pf-opt-dir-on': options.sortReversed.value }"
        :aria-pressed="options.sortReversed.value"
        :aria-label="`Sort direction: ${directionLabel}. Activate to reverse.`"
        data-testid="portfolio-sort-direction"
        @click="options.setSortDir(options.sortReversed.value ? 'default' : 'reverse')"
      >
        <span aria-hidden="true">{{ options.sortReversed.value ? '↑' : '↓' }}</span> {{ directionLabel }}
      </button>
    </div>
    <div class="pf-opt-search-row">
      <button type="button" class="pf-opt-btn" aria-label="Collapse all" data-testid="portfolio-collapse-all" @click="collapse.collapseAll(options.grouping.value)">Collapse all</button>
      <button type="button" class="pf-opt-btn" aria-label="Expand all" data-testid="portfolio-expand-all" @click="collapse.expandAll(options.grouping.value)">Expand all</button>
    </div>
    </template>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { usePortfolioViewOptionsInject } from '@/composables/usePortfolioViewOptions'
import { usePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'
import { GROUPINGS } from '@/utils/portfolioGrouping'
import { SORT_OPTIONS } from '@/utils/portfolioSort'

// Issue #2440: grouping, sort, density (native radios, styled as segments; the panel stays open) and
// Collapse all / Expand all for the current grouping.
// Issue #2612: phones get label-left rows (Group / Sort selects, direction button, Density segments; Collapse / Expand in the header).
const compact = usePortfolioCompact()
const options = usePortfolioViewOptionsInject()
const collapse = usePortfolioCollapse()
const groups = [
  { name: 'group', title: 'Group', value: options.grouping, set: options.setGrouping, options: GROUPINGS.map((g) => ({ key: g.key, label: g.label })) },
  // Hints follow the direction (issue #2506): the reversed hint shows while the sort is reversed.
  { name: 'sort', title: 'Sort', value: options.sort, set: options.setSort, get options() { return SORT_OPTIONS.map((o) => ({ key: o.key, label: o.label, hint: options.sortReversed.value ? o.reverseHint : o.hint })) } },
  { name: 'density', title: 'Density', value: options.density, set: options.setDensity, options: [{ key: 'normal', label: 'Normal' }, { key: 'compact', label: 'Compact' }] },
]
const directionLabel = computed(() => {
  const o = SORT_OPTIONS.find((x) => x.key === options.sort.value) || SORT_OPTIONS[0]
  return options.sortReversed.value ? o.reverseHint : o.hint
})
</script>

<style>
.pf-options-panel .pf-opt-radios { margin-bottom: 8px; }
.pf-options-panel .pf-opt-sub { display: block; margin-bottom: 4px; font-size: 12px; color: var(--pf-muted); }
.pf-options-panel .pf-opt-seg { display: flex; flex-wrap: wrap; gap: 4px; }
.pf-options-panel .pf-opt-radio {
  position: relative;
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 13px;
  cursor: pointer;
}
.pf-options-panel .pf-opt-radio input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.pf-options-panel .pf-opt-radio:focus-within { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-options-panel .pf-opt-radio-on { border-color: var(--pf-accent-btn); border-width: 2px; font-weight: 600; background: var(--pf-accent-soft); }
.pf-options-panel .pf-opt-dir { margin-top: 6px; min-height: 32px; }
.pf-options-panel .pf-opt-dir-on { border-color: var(--pf-accent-btn); background: var(--pf-accent-soft); font-weight: 600; }
.pf-options-panel .pf-opt-radio-hint { font-size: 11px; font-weight: 400; color: var(--pf-muted); }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-options-panel .pf-opt-radio, .pf-options-panel .pf-opt-dir { min-height: 44px; }
}
</style>
