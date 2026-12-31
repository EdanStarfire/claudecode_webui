<template>
  <div :id="id" class="pf-options-panel" role="group" aria-label="Options" data-testid="portfolio-options-panel">
    <PortfolioOptionsSearch />
    <PortfolioOptionsProject />
    <PortfolioOptionsStatus :counts="counts" />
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
import PortfolioOptionsProject from './PortfolioOptionsProject.vue'
import PortfolioOptionsStatus from './PortfolioOptionsStatus.vue'
import PortfolioOptionsKey from './PortfolioOptionsKey.vue'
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
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-options-panel .pf-opt-input, .pf-options-panel .pf-opt-btn, .pf-options-panel .pf-opt-item { min-height: 44px; min-width: 44px; }
}
/* Issue #2612: compact phone panel (< 768 px): 34-38 px rows, a two-column status pill grid, label-left selects and segments. Placed after
   the coarse-pointer block so these sizes win; buttons keep a 44 px hit area through a transparent ::before, inputs and selects grow to 44 px. */
@media (max-width: 767.98px) {
  .pf-options-panel { padding: 6px 10px 8px; }
  .pf-options-panel .pf-opt-section { padding: 2px 0; }
  .pf-options-panel .pf-opt-matches { margin: 2px 0 0; }
  .pf-options-panel .pf-opt-h { margin: 0 0 4px; font-size: 11px; letter-spacing: 0.06em; }
  .pf-options-panel .pf-opt-h-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  .pf-options-panel .pf-opt-h-row { display: flex; align-items: center; min-height: 24px; }
  .pf-options-panel .pf-opt-hsp { margin-left: auto; display: flex; gap: 4px; }
  .pf-options-panel .pf-opt-mini { position: relative; min-width: 0; min-height: 28px; margin-left: auto; padding: 0 8px; font-size: 12px; text-transform: none; letter-spacing: 0; }
  .pf-options-panel .pf-opt-hsp .pf-opt-mini { margin-left: 0; }
  .pf-options-panel .pf-opt-input { min-height: 36px; font-size: 16px; }
  .pf-options-panel .pf-opt-list { grid-template-columns: 1fr 1fr; gap: 4px; }
  .pf-options-panel .pf-opt-item { position: relative; min-height: 34px; padding: 0 8px; }
  .pf-options-panel .pf-opt-item.pf-opt-zero:not(.pf-opt-on) { opacity: 0.6; }
  .pf-options-panel .pf-opt-item-n { margin-left: auto; }
  .pf-options-panel .pf-opt-btn { min-height: 32px; }
  .pf-options-panel .pf-opt-row { display: flex; align-items: center; gap: 8px; min-height: 36px; }
  .pf-options-panel .pf-opt-rowl { flex: none; width: 58px; font-size: 12.5px; color: var(--pf-muted); }
  .pf-options-panel .pf-opt-select { flex: 1 1 auto; min-width: 0; min-height: 34px; padding: 0 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font-size: 14px; }
  .pf-options-panel .pf-opt-select:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
  .pf-options-panel .pf-opt-dirbtn { position: relative; flex: none; width: 34px; min-width: 34px; min-height: 34px; padding: 0; }
  .pf-options-panel .pf-opt-dirbtn.pf-opt-dir-on { border-color: var(--pf-accent-btn); background: var(--pf-accent-soft); font-weight: 700; }
  .pf-options-panel .pf-opt-segbtns { flex: 1 1 auto; min-width: 0; display: flex; border: 1px solid var(--pf-line); border-radius: 6px; overflow: hidden; }
  .pf-options-panel .pf-opt-segbtn, .pf-options-panel .pf-opt-segbtns .pf-tc-btn {
    position: relative; flex: 1 1 0; min-width: 0; height: 32px; padding: 0 4px; border: 0; border-right: 1px solid var(--pf-line); border-radius: 0;
    background: var(--pf-card); color: var(--pf-text); font-size: 13px; cursor: pointer;
  }
  .pf-options-panel .pf-opt-segbtns > :last-child { border-right: 0; }
  .pf-options-panel .pf-opt-segbtn[aria-pressed='true'], .pf-options-panel .pf-opt-segbtns .pf-tc-active { background: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 600; }
  .pf-options-panel .pf-opt-segbtn:focus-visible, .pf-options-panel .pf-opt-segbtns .pf-tc-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
  .pf-options-panel .pf-opt-sum { display: flex; align-items: center; min-height: 32px; font-size: 12.5px; color: var(--pf-muted); cursor: pointer; }
  .pf-options-panel .pf-opt-sum:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
  .pf-options-panel .pf-opt-clear-all { margin-top: 4px; }
}
@media (max-width: 767.98px) and (pointer: coarse) {
  .pf-options-panel .pf-opt-input, .pf-options-panel .pf-opt-select { min-height: 44px; }
  .pf-options-panel .pf-opt-item::before, .pf-options-panel .pf-opt-mini::before, .pf-options-panel .pf-opt-dirbtn::before,
  .pf-options-panel .pf-opt-segbtn::before, .pf-options-panel .pf-opt-segbtns .pf-tc-btn::before { content: ''; position: absolute; inset: -5px -2px; }
  .pf-options-panel .pf-opt-segbtn, .pf-options-panel .pf-opt-segbtns .pf-tc-btn { overflow: visible; }
  .pf-options-panel .pf-opt-segbtns { overflow: visible; }
  .pf-options-panel .pf-opt-segbtns > :first-child { border-radius: 5px 0 0 5px; }
  .pf-options-panel .pf-opt-segbtns > :last-child { border-radius: 0 5px 5px 0; }
  .pf-options-panel .pf-opt-btn { position: relative; }
  .pf-options-panel .pf-opt-btn:not(.pf-opt-mini):not(.pf-opt-dirbtn)::before { content: ''; position: absolute; inset: -6px -2px; }
}
</style>
