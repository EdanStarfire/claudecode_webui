<template>
  <div
    v-if="tip"
    class="pf-stint-tip"
    role="tooltip"
    data-testid="portfolio-stint-tooltip"
    :style="{ left: `${tip.x}px`, top: `${tip.y}px` }"
  >{{ tip.text }}</div>
</template>

<script setup>
import { onBeforeUnmount, ref } from 'vue'

// Issue #2436 (P4): one tooltip for the whole grid. PortfolioRows delegates pointer / focus events
// on [data-stint] elements (text in `data-tip`) to show()/hide(); this component only renders.
const tip = ref(null)
function show(text, x, y) { tip.value = { text, x, y } }
function hide() { tip.value = null }
onBeforeUnmount(hide)
defineExpose({ show, hide })
</script>

<style scoped>
.pf-stint-tip {
  position: fixed;
  z-index: 20;
  max-width: 280px;
  transform: translate(8px, 10px);
  padding: 4px 8px;
  font-size: 12px;
  line-height: 1.3;
  color: var(--pf-text);
  background: var(--pf-panel);
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  pointer-events: none;
  white-space: normal;
}
</style>
