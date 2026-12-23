<template>
  <div class="pf-scope-bar" data-testid="portfolio-scope-bar">
    <div class="pf-scope-row">
      <PortfolioProjectSelect :scope="scope" />
      <span class="pf-breadcrumb" aria-hidden="true">&#8250; Portfolio</span>
    </div>
    <div
      v-if="notice"
      class="pf-notice"
      role="status"
      data-testid="portfolio-notice"
    >
      <span class="pf-notice-text">Project not found — showing all projects.</span>
      <button
        type="button"
        class="pf-notice-dismiss"
        aria-label="Dismiss notice"
        @click="$emit('dismiss-notice')"
      >&#215;</button>
    </div>
  </div>
</template>

<script setup>
import PortfolioProjectSelect from './PortfolioProjectSelect.vue'

// Issue #2428: scope bar (project dropdown, breadcrumb, unknown-project notice).
defineProps({
  scope: { type: String, default: 'all' },
  notice: { type: Boolean, default: false },
})
defineEmits(['dismiss-notice'])
</script>

<style scoped>
.pf-scope-bar {
  grid-area: scope;
  min-height: 42px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  padding: 5px 12px;
  background: var(--pf-panel);
  border-bottom: 1px solid var(--pf-line);
  min-width: 0;
}

.pf-scope-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.pf-breadcrumb {
  font-size: 13px;
  color: var(--pf-muted);
  white-space: nowrap;
}

.pf-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 4px 2px 8px;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  background: var(--pf-accent-soft);
  color: var(--pf-text);
  font-size: 13px;
}

.pf-notice-text { flex: 1; min-width: 0; }

.pf-notice-dismiss {
  min-width: 32px;
  min-height: 32px;
  border: 0;
  background: transparent;
  color: var(--pf-text);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  border-radius: 4px;
}

.pf-notice-dismiss:focus-visible {
  outline: 2px solid var(--pf-accent) !important;
  outline-offset: -2px;
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-notice-dismiss { min-width: 44px; min-height: 44px; }
}
</style>
