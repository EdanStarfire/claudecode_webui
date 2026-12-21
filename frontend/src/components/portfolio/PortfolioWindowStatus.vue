<template>
  <span
    v-for="s in spans"
    :key="s.key"
    class="pf-win"
    :class="`pf-win-${s.kind}`"
    :style="{ left: `${s.x0}px`, width: `${s.x1 - s.x0}px` }"
    :data-kind="s.kind"
    data-testid="portfolio-window-status"
  />
</template>

<script setup>
import { computed } from 'vue'

// Issue #2438 (Portfolio P5): hatched spans over the time ranges that are loading, failed or too large
// to load (AC15/16). Rows and stints stay; this layer sits in the grid overlay, below stints and markers.
const props = defineProps({
  scale: { type: Object, required: true },
  loading: { type: Array, default: () => [] },
  failed: { type: Array, default: () => [] },
  tooLarge: { type: Array, default: () => [] },
})

const spans = computed(() => {
  const w = props.scale.widthPx
  const out = []
  const add = (kind, list) => {
    for (const r of list) {
      const x0 = Math.max(0, props.scale.x(r.from))
      const x1 = Math.min(w, props.scale.x(r.to))
      if (x1 - x0 >= 1) out.push({ kind, key: `${kind}-${r.from}-${r.to}`, x0, x1 })
    }
  }
  add('failed', props.failed)
  add('toolarge', props.tooLarge)
  add('loading', props.loading)
  return out
})
</script>

<style scoped>
.pf-win { position: absolute; top: 0; bottom: 0; opacity: 0.55; }
.pf-win-loading { background: repeating-linear-gradient(135deg, var(--pf-line) 0 1px, transparent 1px 7px); }
.pf-win-failed { background: repeating-linear-gradient(135deg, var(--pf-muted) 0 1px, transparent 1px 7px); }
.pf-win-toolarge { background: repeating-linear-gradient(45deg, var(--pf-muted) 0 1px, transparent 1px 7px); border-left: 1px dashed var(--pf-muted); border-right: 1px dashed var(--pf-muted); }
@media (prefers-reduced-motion: no-preference) {
  .pf-win-loading { animation: pf-win-pulse 1.6s ease-in-out infinite; }
  @keyframes pf-win-pulse { 0%, 100% { opacity: 0.3; } 50% { opacity: 0.7; } }
}
</style>
