<template>
  <li class="aag-row" :class="{ 'aag-arrived': arrived }" :data-aag-row="entry.id" :data-kind="entry.kind" data-testid="aag-row">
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
    <div class="aag-row-actions"><slot name="actions" /></div>
  </li>
</template>

<script setup>
import { computed } from 'vue'
import PortfolioStatusDot from '../portfolio/PortfolioStatusDot.vue'
import { displayStatus } from '@/utils/portfolioStatus'

// Issue #2632: the shared row frame (status dot, name, project, meta / detail / actions slots). Names and agent-written text are
// rendered through text interpolation only. AG4 changes the slot contents of the Blocking / Unread rows, not this frame.
const props = defineProps({
  entry: { type: Object, required: true },
  arrived: { type: Boolean, default: false },
})
const status = computed(() => displayStatus(props.entry.session))
</script>
