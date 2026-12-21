<template>
  <button
    v-if="actions.enabled"
    ref="btn"
    type="button"
    class="pf-menu-btn"
    :class="{ 'pf-menu-btn-on': isOpen }"
    data-pf-no-open
    data-testid="portfolio-menu-button"
    aria-haspopup="menu"
    :aria-expanded="isOpen ? 'true' : 'false'"
    :aria-label="label"
    :title="label"
    @click.stop="openMenu"
    @keydown="onKey"
  >
    <svg width="14" height="4" viewBox="0 0 14 4" aria-hidden="true" focusable="false">
      <circle cx="2" cy="2" r="1.6" fill="currentColor" />
      <circle cx="7" cy="2" r="1.6" fill="currentColor" />
      <circle cx="12" cy="2" r="1.6" fill="currentColor" />
    </svg>
  </button>
</template>

<script setup>
import { computed, ref } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'

// Issue #2441 (P8): the ⋯ button of a row. `data-pf-no-open` + @click.stop keep the row's click and keys
// from firing. Quiet at rest, full on hover / focus, always visible on touch.
const props = defineProps({
  menuId: { type: String, required: true },
  label: { type: String, required: true },
  getItems: { type: Function, required: true },
  onSelect: { type: Function, required: true },
})
const actions = usePortfolioActionsInject()
const btn = ref(null)
const isOpen = computed(() => actions.menus?.current.value?.id === props.menuId)

function openMenu() {
  if (!btn.value) return
  actions.menus.open({ id: props.menuId, anchorEl: btn.value, label: props.label, getItems: props.getItems, onSelect: props.onSelect })
}
function onKey(e) {
  if (e.key === 'ArrowDown' && !isOpen.value) { e.preventDefault(); openMenu() }
}
defineExpose({ openMenu })
</script>

<style>
.pf-grid .pf-menu-btn {
  flex: none;
  align-self: stretch;
  width: 32px;
  margin: 0 -4px 0 auto;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--pf-muted);
  opacity: 0.6;
  cursor: pointer;
}
.pf-grid .pf-row:hover .pf-menu-btn,
.pf-grid .pf-menu-btn:focus-visible,
.pf-grid .pf-menu-btn-on { opacity: 1; color: var(--pf-text); }
.pf-grid .pf-menu-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
.pf-grid .pf-menu-btn-on { background: var(--pf-accent-soft); }
@media (hover: none) { .pf-grid .pf-menu-btn { opacity: 1; } }
</style>
