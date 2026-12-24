<template>
  <div
    v-if="!pw.phone.value"
    ref="el"
    class="pf-tp-resizer"
    :class="{ 'pf-tp-resizer-active': pw.resizing.value }"
    role="separator"
    aria-orientation="vertical"
    tabindex="0"
    aria-label="Resize panel"
    data-testid="turn-resizer"
    data-no-step
    :aria-valuenow="now"
    :aria-valuemin="pw.bounds.value.min"
    :aria-valuemax="pw.bounds.value.max"
    :aria-valuetext="`${now} pixels`"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @lostpointercapture="onUp"
    @click.stop
    @dblclick.stop.prevent="pw.reset()"
    @keydown="onKey"
  ><span class="pf-tp-grip" aria-hidden="true" /></div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { usePortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'
import { PANEL_STEP, PANEL_STEP_LARGE } from '@/utils/portfolioPanelWidth'

// Issue #2535: the drag / keyboard handle on the left edge of the turn panel. Every event stops here (a drag can
// never close the panel through the scrim, step the turn or move focus out); the pointer is captured so the drag
// stays stable over iframes and the track, and `touch-action: none` keeps a touch drag from scrolling.
const pw = usePortfolioPanelWidth()
const el = ref(null)
const now = computed(() => pw.width.value ?? 0)

let drag = null
let moved = false
let raf = 0
let pending = null
function flush() { raf = 0; if (pending !== null) { pw.setLive(pending); pending = null } }
function onDown(e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  el.value?.focus?.({ preventScroll: true })
  try { el.value.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
  pw.begin()
  moved = false
  drag = { id: e.pointerId, x: e.clientX, w: pw.width.value }
}
function onMove(e) {
  if (!drag || e.pointerId !== drag.id) return
  e.stopPropagation()
  // the panel is anchored right: dragging the left edge to the left widens it
  pending = drag.w + (drag.x - e.clientX)
  moved = true
  if (!raf) raf = requestAnimationFrame(flush)
}
function onUp(e) {
  if (!drag || e.pointerId !== drag.id) return
  e.stopPropagation()
  if (raf) { cancelAnimationFrame(raf); raf = 0 }
  if (pending !== null) { pw.setLive(pending); pending = null }
  try { el.value?.releasePointerCapture(e.pointerId) } catch { /* already released */ }
  drag = null
  if (moved) pw.commit()
  else pw.cancel()
}
onBeforeUnmount(() => { if (raf) cancelAnimationFrame(raf); if (drag) pw.cancel() })

function onKey(e) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const step = e.shiftKey ? PANEL_STEP_LARGE : PANEL_STEP
  let next = null
  // the edge moves with the arrow: Left widens, Right narrows
  if (e.key === 'ArrowLeft') next = now.value + step
  else if (e.key === 'ArrowRight') next = now.value - step
  else if (e.key === 'Home') next = pw.bounds.value.min
  else if (e.key === 'End') next = pw.bounds.value.max
  else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); pw.reset(); return }
  else return
  e.preventDefault()
  e.stopPropagation()
  pw.setNow(next)
}
</script>

<style scoped>
.pf-tp-resizer {
  position: absolute; top: 0; bottom: 0; left: 0; z-index: 6; width: 10px;
  display: flex; align-items: center; justify-content: flex-start;
  cursor: col-resize; touch-action: none; user-select: none;
}
/* the grip is always visible (a thin pill, not colour alone) and strengthens on hover, focus and drag */
.pf-tp-grip { width: 4px; height: 36px; margin-left: 2px; border-radius: 2px; background: var(--pf-muted); opacity: 0.55; }
.pf-tp-resizer:hover .pf-tp-grip,
.pf-tp-resizer:focus-visible .pf-tp-grip,
.pf-tp-resizer-active .pf-tp-grip { opacity: 1; background: var(--pf-accent); height: 56px; }
.pf-tp-resizer:hover, .pf-tp-resizer-active { background: color-mix(in srgb, var(--pf-accent) 14%, transparent); }
.pf-tp-resizer:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
@media (pointer: coarse) { .pf-tp-resizer { width: 20px; } .pf-tp-grip { width: 5px; margin-left: 4px; } }
@media (prefers-reduced-motion: no-preference) { .pf-tp-grip { transition: height 120ms ease, opacity 120ms ease; } }
</style>
