<template>
  <li class="aag-row" :class="{ 'aag-arrived': arrived }" :data-aag-row="entry.id" :data-kind="entry.kind" data-testid="aag-row">
    <component
      :is="openLabel ? 'button' : 'div'"
      :class="openLabel ? 'aag-row-hit' : 'aag-row-body'"
      v-bind="openLabel ? { type: 'button', 'data-aag-open': '' } : {}"
      @click="openLabel && $emit('open', $event.currentTarget)"
    >
      <span v-if="openLabel" class="visually-hidden">{{ openLabel }}</span>
      <PortfolioStatusDot :status="status" :unread="entry.kind === 'unread'" />
      <div class="aag-row-main">
        <div class="aag-row-line">
          <span class="aag-row-name" :title="entry.name">{{ entry.name }}</span>
          <span class="aag-row-project">{{ entry.projectName || 'No project' }}</span>
        </div>
        <div class="aag-row-meta"><slot name="meta" /></div>
        <slot name="detail" />
        <slot name="form" />
      </div>
    </component>
    <div class="aag-row-actions"><slot name="actions" /></div>
  </li>
</template>

<script setup>
import { computed } from 'vue'
import PortfolioStatusDot from '../portfolio/PortfolioStatusDot.vue'
import { displayStatus } from '@/utils/portfolioStatus'

// Issue #2632: the shared row frame (status dot, name, project, meta / detail / actions slots). Names and agent-written text are
// rendered through text interpolation only. Issue #2633: with `openLabel` the dot and text form ONE button (the whole card opens
// the panel); its slot content must then be phrasing elements (spans, no p / div-only semantics beyond layout).
const props = defineProps({
  entry: { type: Object, required: true },
  arrived: { type: Boolean, default: false },
  openLabel: { type: String, default: '' },
})
defineEmits(['open'])
const status = computed(() => displayStatus(props.entry.session))
</script>

<style>
.aag-row-body { display: contents; }
.aag-row-hit {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 44px;
  margin: -8px 0 -8px -4px;
  padding: 8px 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.aag-row-hit:hover { background: var(--pf-accent-soft); }
.aag-row-hit:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.aag-row-hit > .pf-dot-wrap { margin-top: 3px; }
.aag-row-hit .aag-row-main { flex-basis: auto; }
.aag-row:has(> .aag-row-hit) .aag-row-actions:empty { display: none; }
</style>
