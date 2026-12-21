<template>
  <div
    v-if="text"
    class="pf-rebuild"
    role="status"
    aria-live="polite"
    :title="title"
    data-testid="portfolio-history-rebuild"
  >
    <span class="pf-rebuild-dot" aria-hidden="true" />
    <span class="pf-rebuild-text">{{ text }}</span>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { plural } from '@/utils/portfolioPlural'

// Issue #2437 (P4.5): quiet inline progress of the automatic history rebuild, above the footer
// (below the rows, so it never shifts them) and independent of the 413 / 503 notice.
const props = defineProps({
  rebuild: { type: Object, default: null }, // {state, done, total, unrebuildable}
})

const running = computed(() => props.rebuild?.state === 'running')
const text = computed(() => {
  if (!running.value) return ''
  const { done, total } = props.rebuild
  if (total > 0 && done >= total) return 'Rebuilding history… finishing'
  if (total > 0) return `Rebuilding history… ${done} of ${total}`
  return 'Rebuilding history…'
})
const title = computed(() => {
  const n = props.rebuild?.unrebuildable || 0
  if (!n) return 'Older history is being rebuilt from session messages.'
  return `${plural(n, 'session')} could not be rebuilt`
})
</script>

<style scoped>
.pf-rebuild {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 0 12px;
  font-size: 12px;
  color: var(--pf-muted);
  background: var(--pf-header);
  border-top: 1px solid var(--pf-line);
  white-space: nowrap;
  overflow: hidden;
}
.pf-rebuild-text { overflow: hidden; text-overflow: ellipsis; }
.pf-rebuild-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border: 2px solid var(--pf-accent);
  border-top-color: transparent;
  border-radius: 50%;
  animation: pf-rebuild-spin 1s linear infinite;
}
@keyframes pf-rebuild-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .pf-rebuild-dot { animation: none; border-top-color: var(--pf-accent); }
}
</style>
