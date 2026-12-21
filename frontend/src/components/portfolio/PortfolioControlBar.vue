<template>
  <div class="pf-control-bar" role="toolbar" aria-label="Timeline controls" data-testid="portfolio-control-bar">
    <PortfolioTimeControls />
  </div>
</template>

<script setup>
import PortfolioTimeControls from './PortfolioTimeControls.vue'

// Issue #2438 (Portfolio P5): the control area under the scope bar. It holds ONLY the time controls,
// pushed to the right; P6 adds its own left side later (no placeholder controls here).
</script>

<style scoped>
.pf-control-bar {
  min-height: 48px;
  box-sizing: border-box;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 4px 8px;
  padding: 8px 12px;
  background: var(--pf-bg);
  border-bottom: 1px solid var(--pf-line);
}
</style>
