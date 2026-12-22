<template>
  <div
    v-if="tip"
    ref="el"
    class="pf-name-tip"
    role="tooltip"
    aria-hidden="true"
    data-testid="portfolio-name-tip"
    :style="style"
  >
    <div class="pf-name-tip-name" dir="auto" data-testid="portfolio-name-tip-name">{{ tip.text }}</div>
    <div v-if="tip.desc" class="pf-name-tip-desc" dir="auto" data-testid="portfolio-name-tip-desc">{{ tip.desc }}</div>
  </div>
</template>

<script setup>
import { nextTick, onBeforeUnmount, ref } from 'vue'

// Issue #2470: the full name of a truncated Session / group name (plus the session's description as a muted
// second line). One instance for the whole grid, like PortfolioStintTooltip; PortfolioRows delegates the
// hover / focus / long-press events (usePortfolioNameTip). aria-hidden: the row's aria-label already carries
// the name, so the tooltip must not be announced twice.
const MARGIN = 8
const tip = ref(null)
const style = ref({ left: '0px', top: '0px', visibility: 'hidden' })
const el = ref(null)

async function show({ text, desc = '', rect }) {
  tip.value = { text, desc, rect }
  style.value = { left: `${rect.left}px`, top: `${rect.bottom + 4}px`, visibility: 'hidden' }
  await nextTick()
  if (!tip.value || !el.value) return
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  const r = el.value.getBoundingClientRect()
  let left = Math.min(rect.left, vw - r.width - MARGIN)
  left = Math.max(MARGIN, left)
  let top = rect.bottom + 4
  if (top + r.height > vh - MARGIN && rect.top - 4 - r.height >= MARGIN) top = rect.top - 4 - r.height
  style.value = { left: `${left}px`, top: `${top}px`, visibility: 'visible' }
}
function hide() { tip.value = null }
onBeforeUnmount(hide)
defineExpose({ show, hide, isOpen: () => !!tip.value })
</script>

<style scoped>
.pf-name-tip {
  position: fixed;
  z-index: 21;
  max-width: min(360px, calc(100vw - 16px));
  padding: 6px 8px;
  font-size: 12px;
  line-height: 1.35;
  color: var(--pf-text);
  background: var(--pf-panel);
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  pointer-events: none;
  white-space: normal;
}
.pf-name-tip-name { font-weight: 600; overflow-wrap: anywhere; }
.pf-name-tip-desc {
  margin-top: 4px;
  color: var(--pf-muted);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 10;
  line-clamp: 10;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-line;
}
</style>
