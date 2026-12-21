<template>
  <div v-if="tv" ref="root" class="pf-time-controls" data-testid="portfolio-time-controls">
    <span class="pf-range-text" data-testid="portfolio-range-text">{{ tv.rangeText.value }}</span>
    <button
      v-if="!tv.atNow.value"
      type="button"
      class="pf-tc-btn pf-now-btn"
      data-testid="portfolio-now-button"
      @click="goNow"
    >Now &#8677;</button>
    <div class="pf-tc-group" role="group" aria-label="Time range" data-testid="portfolio-range-group">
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
    <div class="pf-tc-group" role="group" aria-label="Zoom" data-testid="portfolio-zoom-group">
      <button
        type="button"
        class="pf-tc-btn"
        aria-label="Zoom out"
        :aria-disabled="tv.canZoomOut.value ? null : 'true'"
        data-testid="portfolio-zoom-out"
        @click="tv.canZoomOut.value && tv.zoomStep(-1)"
      >&minus;</button>
      <button
        type="button"
        class="pf-tc-btn"
        aria-label="Zoom in"
        :aria-disabled="tv.canZoomIn.value ? null : 'true'"
        data-testid="portfolio-zoom-in"
        @click="tv.canZoomIn.value && tv.zoomStep(1)"
      >+</button>
    </div>
  </div>
</template>

<script setup>
import { inject, ref } from 'vue'
import { PORTFOLIO_TIME_VIEW } from '@/composables/usePortfolioTimeView'
import { RANGE_KEYS, RANGE_LABEL } from '@/utils/portfolioView'

// Issue #2438 (Portfolio P5): range text, "Now" (only when away from now; leftmost of the cluster so
// nothing else shifts), the range buttons and zoom -/+. Every control is a real button >= 32 px.
const tv = inject(PORTFOLIO_TIME_VIEW, null)
const root = ref(null)

function goNow() {
  tv.toNow()
  // Focus follows to the timeline region: the button disappears once the view is at now.
  root.value?.closest('.pf-view')?.querySelector('[data-pf-timeline-region]')?.focus()
}
</script>

<style scoped>
.pf-time-controls { display: contents; }
.pf-range-text {
  flex: 0 1 auto;
  min-width: 11ch;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--pf-muted);
  white-space: nowrap;
}
.pf-tc-group { flex: none; display: inline-flex; gap: 2px; }
.pf-tc-btn {
  flex: none;
  min-width: 32px;
  height: 32px;
  padding: 0 8px;
  font-size: 12px;
  color: var(--pf-text);
  background: transparent;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  cursor: pointer;
}
.pf-tc-btn:hover { background: var(--pf-accent-soft); }
.pf-tc-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-tc-active { background: var(--pf-accent-btn); color: var(--pf-on-accent); border-color: var(--pf-accent-btn); }
.pf-tc-active:hover { background: var(--pf-accent-btn); }
.pf-tc-btn[aria-disabled='true'] { opacity: 0.4; cursor: default; }
.pf-tc-btn[aria-disabled='true']:hover { background: transparent; }
</style>
