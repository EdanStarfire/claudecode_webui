<template>
  <span ref="root" class="pf-options-menu">
    <button
      ref="btn"
      type="button"
      class="pf-options-btn"
      :aria-label="label"
      aria-haspopup="true"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="panelId"
      data-testid="portfolio-options-button"
      @click="open = !open"
    >&#9776;<span v-if="badge" class="pf-options-badge" aria-hidden="true" data-testid="portfolio-options-badge">{{ badge }}</span></button>
    <PortfolioOptionsPanel v-if="open" :id="panelId" :counts="counts" :style="maxHeight ? { maxHeight } : null" />
  </span>
</template>

<script setup>
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import PortfolioOptionsPanel from './PortfolioOptionsPanel.vue'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'
import { usePortfolioViewOptionsInject } from '@/composables/usePortfolioViewOptions'
import { PORTFOLIO_TIME_VIEW } from '@/composables/usePortfolioTimeView'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'
import { changedOptionsCount } from '@/utils/portfolioFilter'
import { providePortfolioPanel } from '@/composables/usePortfolioPanel'
import { ESC_PRIORITY, usePortfolioEscLayer } from '@/composables/usePortfolioEsc'

// Issue #2439: the options button and its non-modal disclosure panel. Esc, an outside pointerdown (touch
// too) and the button close it; Tab never closes it and nothing is trapped. Esc goes through the page's
// Esc layer registry (an open menu or project list closes first; Esc with the panel closed is untouched).
defineProps({ counts: { type: Object, default: () => ({}) } })
// Issue #2507: a badge with the number of selected custom groups keeps an active group filter visible with the panel closed (phones hide the summary line).
const filters = usePortfolioFiltersInject()
// Issue #2553: project and global group selections count together.
const groupCount = computed(() => filters.groups.value.size + filters.globalGroups.value.size)
// Issue #2612: on phones the badge counts every option / filter that differs from its default (the bar shows only the selection).
const compact = usePortfolioCompact()
const PHONE_PANEL_MAX = 420
const options = usePortfolioViewOptionsInject()
const tv = inject(PORTFOLIO_TIME_VIEW, null)
const changed = computed(() => changedOptionsCount({
  query: filters.query.value, status: filters.status.value, groups: filters.groups.value.size, globalGroups: filters.globalGroups.value.size,
  grouping: options.grouping.value, sort: options.sort.value, sortReversed: options.sortReversed.value, density: options.density.value, range: tv?.activeRange.value ?? undefined,
}))
const badge = computed(() => (compact.value ? changed.value : groupCount.value))
const label = computed(() => {
  if (compact.value) return changed.value ? `Options, ${changed.value} changed` : 'Options'
  return groupCount.value ? `Options, ${groupCount.value} ${filters.globalGroups.value.size ? '' : 'custom '}${groupCount.value === 1 ? 'group' : 'groups'} selected` : 'Options'
})
let seq = 0
const panelId = `pf-options-panel-${++seq}-${Math.random().toString(36).slice(2, 7)}`
const open = ref(false)
const root = ref(null)
const btn = ref(null)
// Sections (Actions) close the panel before opening their confirmation (focus returns to the button; a confirmation then takes it).
providePortfolioPanel({ close() { open.value = false; btn.value?.focus() } })
// The page frame clips its overflow, so a panel taller than the room under the bar would lose its
// lower part: bound it by min(70vh, 560 px, the space down to the frame's bottom edge).
const maxHeight = ref('')
function measure() {
  const bar = root.value?.closest('.pf-control-bar')
  const view = bar?.closest('.pf-view')
  if (!bar || !view) { maxHeight.value = ''; return }
  const room = view.getBoundingClientRect().bottom - bar.getBoundingClientRect().bottom - 8
  // Issue #2612: on phones the panel is capped at 420 px (the mockup's max height) and scrolls inside, so the timeline stays partly visible
  const cap = compact.value ? PHONE_PANEL_MAX : 560
  maxHeight.value = `${Math.max(160, Math.floor(Math.min(room, window.innerHeight * 0.7, cap)))}px`
}

function closeByEsc() {
  const a = document.activeElement
  const inside = root.value?.contains(a)
  open.value = false
  if (inside || !a || a === document.body) btn.value?.focus()
}
usePortfolioEscLayer({ id: 'optionsPanel', priority: ESC_PRIORITY.optionsPanel, isOpen: () => open.value, close: closeByEsc })
function onPointerDown(e) {
  if (!root.value?.contains(e.target)) open.value = false
}
function attach() {
  document.addEventListener('pointerdown', onPointerDown)
  window.addEventListener('resize', measure)
}
function detach() {
  document.removeEventListener('pointerdown', onPointerDown)
  window.removeEventListener('resize', measure)
}
watch(open, (v) => { if (v) { attach(); nextTick(measure) } else detach() })
onBeforeUnmount(detach)
</script>

<style scoped>
.pf-options-btn {
  position: relative;
  min-width: 32px;
  min-height: 32px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.pf-options-badge {
  position: absolute;
  top: -6px;
  right: -6px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 8px;
  background: var(--pf-accent-btn);
  color: var(--pf-on-accent);
  font-size: 11px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
}
.pf-options-btn[aria-expanded='true'] { background: var(--pf-accent-soft, var(--pf-panel)); }
.pf-options-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-options-btn { min-width: 44px; min-height: 44px; }
}
/* Issue #2612: phones: a 36 px button; on a coarse pointer the 44 px hit area is a transparent ::before, the bar does not grow */
@media (max-width: 767.98px) {
  .pf-options-btn { min-width: 36px; min-height: 36px; padding: 0; }
  .pf-options-btn::before { content: ''; position: absolute; inset: -4px; }
}
</style>
