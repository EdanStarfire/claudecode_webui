<template>
  <button
    v-if="actions.enabled && entry && entry.resetCount > 0"
    ref="btn"
    type="button"
    class="pf-run-chip"
    :class="{ 'pf-run-chip-on': isOpen }"
    data-pf-no-open
    :tabindex="tabStop ? 0 : -1"
    :aria-haspopup="'menu'"
    :aria-expanded="isOpen ? 'true' : 'false'"
    :aria-label="`${name}: ${text}, earlier runs`"
    :title="title"
    data-testid="portfolio-run-chip"
    @click.stop="openMenu"
    @keydown="onKey"
  >{{ text }}</button>
</template>

<script setup>
import { computed, ref } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { chipText, chipTitle } from '@/utils/portfolioRuns'
import { runMenuItems } from '@/utils/portfolioMenus'

// Issue #2537: "run N" in the name cell of a session that has been reset by its owner. Opens the run picker
// (the shared row menu): one run at a time, never all.
const props = defineProps({
  sessionId: { type: String, required: true },
  name: { type: String, required: true },
  entry: { type: Object, default: null },
  expanded: { type: Object, default: null }, // Map run number -> state, from the stints store
  nowMs: { type: Number, required: true },
  tabStop: { type: Boolean, default: false },
})
const emit = defineEmits(['expand', 'collapse-all', 'open-panel'])
const actions = usePortfolioActionsInject()
const btn = ref(null)
const menuId = computed(() => `runs:${props.sessionId}`)
const isOpen = computed(() => actions.menus?.current.value?.id === menuId.value)
const text = computed(() => chipText(props.entry))
const title = computed(() => chipTitle(props.entry, props.nowMs))

function openMenu() {
  if (!btn.value) return
  actions.menus.open({
    id: menuId.value,
    anchorEl: btn.value,
    label: `Earlier runs of ${props.name}`,
    getItems: () => runMenuItems(props.entry, { expanded: new Set(props.expanded?.keys?.() ?? []), nowMs: props.nowMs }),
    onSelect: (key) => {
      if (key === 'collapse-runs') emit('collapse-all')
      else if (key.startsWith('run:')) emit('expand', Number(key.slice(4)))
      else if (key.startsWith('panel:')) emit('open-panel', Number(key.slice(6)))
    },
  })
}
function onKey(e) {
  if (e.key === 'ArrowDown' && !isOpen.value) { e.preventDefault(); openMenu() }
}
defineExpose({ openMenu })
</script>

<style>
.pf-grid .pf-run-chip {
  flex: none;
  margin-left: 6px;
  padding: 0 6px;
  height: 16px;
  line-height: 14px;
  font-size: 10px;
  font-weight: 600;
  color: var(--pf-muted);
  background: var(--pf-run-past);
  border: 1px solid var(--pf-run-tick);
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
}
.pf-grid .pf-run-chip:hover,
.pf-grid .pf-run-chip-on { color: var(--pf-text); }
.pf-grid .pf-run-chip:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
/* Phones: the 168 px name column has no room for it (the name would shrink to a letter); the run is still in the
   row's accessible name, the placeholder segments are buttons, and the turn panel header names the run. */
@media (max-width: 767.98px) { .pf-grid .pf-run-chip { display: none; } }
@media (pointer: coarse) and (min-width: 768px) { .pf-grid .pf-run-chip { min-width: 44px; height: 24px; } }
</style>
