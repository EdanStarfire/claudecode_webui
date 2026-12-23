<template>
  <div v-if="notice" class="pf-stints-notice" :class="`pf-notice-${notice.kind}`" role="status" data-testid="portfolio-stints-notice">
    <span class="pf-notice-text">{{ notice.text }}</span>
    <button v-if="notice.retry" type="button" class="pf-notice-btn" data-testid="portfolio-stints-retry" @click="$emit('retry')">Retry</button>
    <button type="button" class="pf-notice-btn" aria-label="Dismiss" @click="$emit('dismiss')">&times;</button>
  </div>
</template>

<script setup>
// Issue #2436 (P4): slim status bar above the grid for stint-load problems (413 retry text, 503).
defineProps({ notice: { type: Object, default: null } })
defineEmits(['retry', 'dismiss'])
</script>

<style scoped>
.pf-stints-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 12px;
  font-size: 12px;
  color: var(--pf-text);
  background: var(--pf-header);
  border-bottom: 1px solid var(--pf-line);
}
.pf-notice-warn { border-left: 3px solid var(--pf-st-paused); }
.pf-notice-info { border-left: 3px solid var(--pf-accent); }
.pf-notice-text { flex: 1 1 auto; min-width: 0; }
.pf-notice-btn {
  flex: none;
  min-height: 24px;
  padding: 0 8px;
  font-size: 12px;
  color: var(--pf-text);
  background: transparent;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  cursor: pointer;
}
.pf-notice-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-notice-btn { min-height: 44px; min-width: 44px; }
}
</style>
