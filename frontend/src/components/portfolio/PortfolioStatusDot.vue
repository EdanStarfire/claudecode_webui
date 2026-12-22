<template>
  <span
    class="pf-dot-wrap"
    :class="{ 'pf-unread': unread }"
    data-testid="portfolio-status-dot"
    :data-status="status.key"
    :data-shape="status.shape"
    :data-unread="unread ? 'true' : null"
  >
    <span
      class="pf-dot"
      :class="[`pf-shape-${status.shape}`, { 'pf-pulse': pulses }]"
      :style="{ '--pf-dot': `var(${status.token})` }"
      aria-hidden="true"
    />
    <span class="pf-sr">{{ status.label }}{{ unread ? ', unread' : '' }}</span>
  </span>
</template>

<script setup>
import { computed } from 'vue'

// Issue #2429: status glyph. Shape carries the status (filled circle, half circle, triangle, ring,
// square; turn panel only: diamond); the unread overlay is a ring around any of them; text is always present for screen readers.
const props = defineProps({
  status: { type: Object, required: true }, // displayStatus() result
  unread: { type: Boolean, default: false },
})
const pulses = computed(() => props.status.key === 'processing' || props.status.key === 'starting')
</script>

<style scoped>
.pf-dot-wrap {
  flex: none;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  box-sizing: border-box;
}
.pf-dot-wrap.pf-unread {
  border: 2px solid var(--pf-st-unread);
  box-shadow: 0 0 0 1px var(--pf-st-unread-edge), inset 0 0 0 1px var(--pf-st-unread-edge);
}
.pf-dot {
  width: 10px;
  height: 10px;
  box-sizing: border-box;
  display: block;
}
.pf-unread .pf-dot { width: 7px; height: 7px; }
.pf-shape-filled { border-radius: 50%; background: var(--pf-dot); }
.pf-shape-ring { border-radius: 50%; border: 2px solid var(--pf-dot); background: transparent; }
.pf-shape-half {
  border-radius: 50%;
  border: 2px solid var(--pf-dot);
  background: linear-gradient(to right, var(--pf-dot) 50%, transparent 50%);
}
.pf-shape-triangle { background: var(--pf-dot); clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.pf-shape-square { background: var(--pf-dot); border-radius: 1px; }
/* Issue #2460: neutral diamond = a turn that was continued in the next one (turn panel only) */
.pf-shape-diamond { background: var(--pf-dot); clip-path: polygon(50% 0, 100% 50%, 50% 100%, 0 50%); }

@media (prefers-reduced-motion: no-preference) {
  .pf-pulse { animation: pf-pulse 1.6s ease-in-out infinite; }
  @keyframes pf-pulse { 50% { opacity: 0.45; } }
}

.pf-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.pf-dot-wrap { position: relative; }
</style>
