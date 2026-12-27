<template>
  <div :id="id" class="pf-options-panel" role="group" aria-label="Options" data-testid="portfolio-options-panel">
    <PortfolioOptionsSearch />
    <PortfolioOptionsStatus :counts="counts" />
    <PortfolioOptionsGroups />
    <PortfolioOptionsGlobalFilter />
    <PortfolioOptionsGlobalGroups />
    <PortfolioOptionsView />
    <PortfolioOptionsTimeRange />
    <PortfolioOptionsActions />
    <PortfolioOptionsKey />
  </div>
</template>

<script setup>
import PortfolioOptionsSearch from './PortfolioOptionsSearch.vue'
import PortfolioOptionsStatus from './PortfolioOptionsStatus.vue'
import PortfolioOptionsKey from './PortfolioOptionsKey.vue'
import PortfolioOptionsGroups from './PortfolioOptionsGroups.vue'
import PortfolioOptionsGlobalFilter from './PortfolioOptionsGlobalFilter.vue'
import PortfolioOptionsGlobalGroups from './PortfolioOptionsGlobalGroups.vue'
import PortfolioOptionsView from './PortfolioOptionsView.vue'
import PortfolioOptionsTimeRange from './PortfolioOptionsTimeRange.vue'
import PortfolioOptionsActions from './PortfolioOptionsActions.vue'

// Issue #2439 (P6): options panel, part 1. A fixed ordered list of independent sections (Search, Status,
// View, Time range (phone only), Key); each injects the state it needs, so P7 only adds a sibling composable and a section.
defineProps({ id: { type: String, required: true }, counts: { type: Object, default: () => ({}) } })
</script>

<style>
.pf-options-panel {
  position: absolute;
  top: 100%;
  left: 12px;
  z-index: 30; /* above the sticky grid header (3), the stint tooltip (20) and the time controls */
  box-sizing: border-box;
  width: min(480px, calc(100% - 24px));
  max-height: min(70vh, 560px);
  overflow: auto;
  padding: 8px 12px 12px;
  background: var(--pf-card);
  color: var(--pf-text);
  border: 1px solid var(--pf-line);
  border-radius: 8px;
  box-shadow: 0 8px 20px var(--pf-grid-strong);
}
.pf-options-panel .pf-opt-section { padding: 8px 0; border-bottom: 1px solid var(--pf-line); }
.pf-options-panel .pf-opt-section:last-child { border-bottom: 0; }
.pf-options-panel .pf-opt-h { margin: 0 0 6px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-options-panel .pf-opt-search-row { display: flex; gap: 6px; }
.pf-options-panel .pf-opt-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 32px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-bg);
  color: var(--pf-text);
  font-size: 14px;
}
.pf-options-panel .pf-opt-input:focus-visible,
.pf-options-panel .pf-opt-btn:focus-visible,
.pf-options-panel .pf-opt-item:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-options-panel .pf-opt-matches { margin: 6px 0 0; font-size: 12px; color: var(--pf-muted); }
.pf-options-panel .pf-opt-btn {
  min-width: 32px;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  cursor: pointer;
}
.pf-options-panel .pf-opt-btn:disabled { opacity: 0.5; cursor: default; }
.pf-options-panel .pf-opt-clear-all { margin-top: 6px; }
.pf-options-panel .pf-opt-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.pf-options-panel .pf-opt-item {
  width: 100%;
  min-height: 32px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.pf-options-panel .pf-opt-item.pf-opt-on { background: var(--pf-accent-btn); color: var(--pf-on-accent); border-color: var(--pf-accent-btn); }
.pf-options-panel .pf-opt-item-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-options-panel .pf-opt-item-n { font-variant-numeric: tabular-nums; font-weight: 600; }
.pf-options-panel .pf-key-list { list-style: none; margin: 0 0 6px; padding: 0; display: grid; gap: 4px; font-size: 13px; }
.pf-options-panel .pf-key-list li { display: flex; align-items: center; gap: 8px; }
.pf-options-panel .pf-key-sw { flex: none; width: 28px; height: 12px; border: 1px solid var(--pf-line); background: var(--pf-card); }
.pf-options-panel .pf-key-note { margin: 4px 0 6px; font-size: 12px; color: var(--pf-muted); }
@media (max-width: 767.98px) {
  .pf-options-panel { left: 0; right: 0; width: auto; border-radius: 0 0 8px 8px; }
  .pf-options-panel .pf-opt-list { grid-template-columns: 1fr; }
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-options-panel .pf-opt-input, .pf-options-panel .pf-opt-btn, .pf-options-panel .pf-opt-item { min-height: 44px; min-width: 44px; }
}
</style>
