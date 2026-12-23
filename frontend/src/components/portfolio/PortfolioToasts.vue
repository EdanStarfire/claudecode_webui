<template>
  <div class="pf-toasts" role="status" aria-live="polite" aria-atomic="false" data-testid="portfolio-toasts">
    <div
      v-for="t in list"
      :key="t.id"
      class="pf-toast"
      :class="`pf-toast-${t.kind}`"
      :data-kind="t.kind"
      data-testid="portfolio-toast"
      @mouseenter="toasts.pause(t.id)"
      @mouseleave="toasts.resume(t.id)"
      @focusin="toasts.pause(t.id)"
      @focusout="toasts.resume(t.id)"
    >
      <span class="pf-toast-icon" aria-hidden="true">{{ ICONS[t.kind] }}</span>
      <span class="pf-toast-text">{{ t.text }}</span>
      <button v-if="!AUTO[t.kind]" type="button" class="pf-toast-x" data-testid="portfolio-toast-dismiss" :aria-label="`Dismiss: ${t.text}`" @click="toasts.dismiss(t.id)">Dismiss</button>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { AUTO_DISMISS_MS } from '@/composables/usePortfolioToasts'

// Issue #2441 (P8): toast stack above the bottom region (confirm bar + footer; PortfolioView measures
// them into --pf-bottom-h). The live region always exists so announcements work. Kind is never colour
// only: each has a glyph. Success / info dismiss themselves; warning and danger stay until dismissed.
const actions = usePortfolioActionsInject()
const toasts = actions.toasts
const list = computed(() => toasts?.toasts.value ?? [])
const AUTO = AUTO_DISMISS_MS
const ICONS = { success: '✓', info: 'ⓘ', warning: '⚠', danger: '✗' }
</script>

<style>
.pf-toasts {
  position: absolute;
  left: 50%;
  bottom: calc(var(--pf-bottom-h, 24px) + 8px);
  transform: translateX(-50%);
  z-index: 1045; /* above the turn panel (1040, issue #2460) */
  width: min(560px, calc(100% - 16px));
  display: flex;
  flex-direction: column;
  gap: 6px;
  pointer-events: none;
}
.pf-toast {
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  background: var(--pf-card);
  color: var(--pf-text);
  border: 1px solid var(--pf-line);
  border-left: 4px solid var(--pf-accent-btn);
  border-radius: 6px;
  box-shadow: 0 4px 12px var(--pf-grid-strong);
  font-size: 13px;
}
.pf-toast-success { border-left-color: var(--pf-st-processing); }
.pf-toast-warning { border-left-color: var(--pf-st-paused); }
.pf-toast-danger { border-left-color: var(--pf-st-error); }
.pf-toast-icon { flex: none; font-weight: 700; }
.pf-toast-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.pf-toast-x {
  flex: none;
  min-height: 24px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  background: transparent;
  color: var(--pf-text);
  font-size: 12px;
  cursor: pointer;
}
@media (pointer: coarse) { .pf-toast-x { min-height: 44px; min-width: 44px; } }
.pf-toast-x:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
</style>
