<template>
  <section
    v-if="open"
    class="pf-confirm"
    :class="{ 'pf-confirm-danger': spec.danger }"
    role="region"
    aria-label="Confirmation"
    aria-live="polite"
    data-testid="portfolio-confirm"
    :data-state="ctl.state.value"
  >
    <div class="pf-confirm-main">
      <span v-if="spec.context" class="pf-confirm-context" data-testid="portfolio-confirm-context">{{ spec.context }}</span>
      <span class="pf-confirm-text" data-testid="portfolio-confirm-text">{{ spec.text }}</span>
      <label v-for="f in spec.fields || []" :key="f.key" class="pf-confirm-field">
        <span class="pf-confirm-field-label">{{ f.label }}</span>
        <input
          v-model="ctl.values.value[f.key]"
          class="pf-confirm-input"
          :class="{ 'pf-confirm-input-wide': f.type === 'text' }"
          type="text"
          :inputmode="f.type === 'number' ? 'numeric' : 'text'"
          :maxlength="f.maxLength || null"
          :disabled="running"
          :aria-label="f.label"
          :aria-invalid="ctl.error.value ? 'true' : null"
          :data-testid="`portfolio-confirm-field-${f.key}`"
          @keydown.enter.prevent="ctl.confirm()"
        >
      </label>
    </div>
    <p v-if="ctl.error.value && !running" class="pf-confirm-error" data-testid="portfolio-confirm-error">{{ ctl.error.value }}</p>
    <p v-if="running" class="pf-confirm-progress" data-testid="portfolio-confirm-progress">{{ ctl.progress.value || 'Working…' }}</p>
    <div class="pf-confirm-actions">
      <button ref="cancelBtn" type="button" class="pf-confirm-btn" :disabled="running" data-testid="portfolio-confirm-cancel" @click="ctl.cancel()">{{ spec.cancelLabel || 'Cancel' }}</button>
      <button
        v-if="spec.secondaryLabel"
        type="button"
        class="pf-confirm-btn"
        :disabled="!ctl.canConfirm.value"
        data-testid="portfolio-confirm-secondary"
        @click="ctl.confirmSecondary()"
      >{{ spec.secondaryLabel }}</button>
      <button
        type="button"
        class="pf-confirm-btn pf-confirm-go"
        :class="{ 'pf-confirm-go-danger': spec.danger }"
        :disabled="!ctl.canConfirm.value"
        data-testid="portfolio-confirm-go"
        @click="ctl.confirm()"
      >{{ running ? 'Working…' : spec.confirmLabel }}</button>
    </div>
  </section>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { ESC_PRIORITY, usePortfolioEscLayer } from '@/composables/usePortfolioEsc'

// Issue #2441 (P8): the single-slot confirmation bar in the grid's `selection` area (P9 reuses it).
// Cancel / Esc in `confirming` perform nothing; while `running` Esc is ignored and the buttons are
// disabled. Esc closes it through the page's Esc layer registry (only while `confirming`; a menu or
// project list that is open closes first).
const actions = usePortfolioActionsInject()
const ctl = actions.confirm
const spec = computed(() => ctl?.spec.value)
const open = computed(() => !!ctl && ctl.state.value !== 'closed' && !!spec.value)
const running = computed(() => ctl?.state.value === 'running')
const cancelBtn = ref(null)

usePortfolioEscLayer({ id: 'confirm', priority: ESC_PRIORITY.confirm, isOpen: () => ctl?.state.value === 'confirming', close: () => ctl.cancel() })

// a new ask moves focus: Cancel for a destructive confirmation (the safe default), else the first field / Confirm
watch(() => ctl?.focusTick.value, async () => {
  if (!open.value) return
  await nextTick()
  const root = document.querySelector('[data-testid="portfolio-confirm"]')
  if (spec.value?.danger) cancelBtn.value?.focus()
  else (root?.querySelector('input') || root?.querySelector('.pf-confirm-go'))?.focus()
})
</script>

<style>
.pf-confirm {
  grid-area: selection;
  box-sizing: border-box;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 8px 12px;
  background: var(--pf-panel);
  color: var(--pf-text);
  border-top: 1px solid var(--pf-line);
  border-left: 4px solid var(--pf-accent-btn);
  font-size: 13px;
}
.pf-confirm-danger { border-left-color: var(--pf-st-error); }
.pf-confirm-main { flex: 1 1 280px; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.pf-confirm-context { font-weight: 600; }
.pf-confirm-context::after { content: ' ·'; font-weight: 400; color: var(--pf-muted); }
.pf-confirm-field { display: inline-flex; align-items: center; gap: 4px; color: var(--pf-muted); }
.pf-confirm-input {
  width: 4.5rem;
  min-height: 32px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-bg);
  color: var(--pf-text);
  font-size: 14px;
}
.pf-confirm-input-wide { width: 16rem; max-width: 100%; }
.pf-confirm-input[aria-invalid='true'] { border-color: var(--pf-st-error); }
.pf-confirm-input:focus-visible,
.pf-confirm-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-confirm-error { flex: 1 0 100%; margin: 0; font-size: 12px; color: var(--pf-text); }
.pf-confirm-error::before { content: '! '; font-weight: 700; color: var(--pf-st-error); }
.pf-confirm-progress { flex: 1 0 100%; margin: 0; font-size: 12px; color: var(--pf-muted); }
.pf-confirm-actions { display: flex; gap: 8px; margin-left: auto; }
.pf-confirm-btn {
  min-width: 32px;
  min-height: 32px;
  padding: 0 14px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 13px;
  cursor: pointer;
}
.pf-confirm-btn:disabled { opacity: 0.5; cursor: default; }
.pf-confirm-go { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 600; }
.pf-confirm-go-danger { background: var(--pf-st-error); border-color: var(--pf-st-error); color: var(--pf-on-accent); }
@media (pointer: coarse) {
  .pf-confirm-btn, .pf-confirm-input { min-height: 44px; min-width: 44px; }
}
@media (max-width: 767.98px) {
  .pf-confirm-actions { flex: 1 0 100%; }
  .pf-confirm-btn { flex: 1 1 0; }
}
</style>
