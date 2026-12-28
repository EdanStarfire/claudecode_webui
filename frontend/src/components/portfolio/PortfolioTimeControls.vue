<template>
  <div v-if="tv" ref="root" class="pf-time-controls" data-testid="portfolio-time-controls">
    <span class="pf-range-text" :class="{ 'pf-range-sr': compact }" data-testid="portfolio-range-text">{{ tv.rangeText.value }}</span>
    <button
      v-if="!tv.atNow.value"
      type="button"
      class="pf-tc-btn pf-now-btn"
      data-testid="portfolio-now-button"
      @click="goNow"
    >Now &#8677;</button>
    <PortfolioRangeButtons v-if="!compact" />
    <div class="pf-tc-group" role="group" aria-label="Zoom" data-testid="portfolio-zoom-group">
      <button
        type="button"
        class="pf-tc-btn"
        aria-label="Zoom out"
        :aria-disabled="tv.canZoomOut.value ? null : 'true'"
        data-testid="portfolio-zoom-out"
        @click="tv.canZoomOut.value && tv.zoomStep(-1)"
      >&minus;</button>
      <span v-if="compact" class="pf-range-key" :title="tv.rangeText.value" aria-hidden="true" data-testid="portfolio-range-key">{{ rangeKey }}</span>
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
import { computed, inject, ref } from 'vue'
import { PORTFOLIO_TIME_VIEW } from '@/composables/usePortfolioTimeView'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'
import PortfolioRangeButtons from './PortfolioRangeButtons.vue'

// Issue #2438 (Portfolio P5): range text, "Now" (only when away from now; leftmost of the cluster so
// nothing else shifts), the range buttons and zoom -/+. Every control is a real button >= 32 px.
const tv = inject(PORTFOLIO_TIME_VIEW, null)
const root = ref(null)
// Issues #2440 / #2612: on phones (< 768 px) the range buttons live in the options panel (one component, never both) and the bar
// shows `- 2w +` (the full range text stays for screen readers and as the label's tooltip).
const compact = usePortfolioCompact()
const rangeKey = computed(() => (tv.activeRange.value === 'all' ? 'All' : tv.activeRange.value) || 'custom')

function goNow() {
  tv.toNow()
  // Focus follows to the timeline region: the button disappears once the view is at now.
  root.value?.closest('.pf-view')?.querySelector('[data-pf-timeline-region]')?.focus()
}
</script>

<style>
.pf-time-controls { display: contents; }
.pf-range-text {
  flex: 0 1 auto;
  min-width: 11ch;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--pf-muted);
  white-space: nowrap;
}
.pf-tc-group { flex: none; display: inline-flex; align-items: center; gap: 2px; }
.pf-range-key { min-width: 3ch; text-align: center; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--pf-muted); }
.pf-range-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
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
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-tc-btn { min-width: 44px; height: 44px; }
}
/* Issue #2612: phones: 32 px zoom buttons keep the bar at one row; on a coarse pointer the 44 px hit area is a transparent ::before */
@media (max-width: 767.98px) {
  .pf-control-compact .pf-tc-btn { position: relative; min-width: 30px; height: 32px; padding: 0; }
  .pf-control-compact .pf-tc-btn::before { content: ''; position: absolute; inset: -6px -3px; }
  .pf-control-compact .pf-now-btn { padding: 0 6px; }
}
</style>
