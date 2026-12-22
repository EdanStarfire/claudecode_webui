<template>
  <div
    v-if="col"
    ref="el"
    class="pf-resizer"
    :class="{ 'pf-resizer-active': col.resizing.value }"
    role="separator"
    aria-orientation="vertical"
    tabindex="0"
    aria-label="Resize Session column"
    data-testid="portfolio-name-resizer"
    data-pf-no-open
    :aria-valuenow="now"
    :aria-valuemin="bounds.min"
    :aria-valuemax="bounds.max"
    :aria-valuetext="`${now} pixels`"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @click.stop
    @dblclick.stop.prevent="col.reset()"
    @keydown="onKey"
  ><span class="pf-resizer-line" aria-hidden="true" /></div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { usePortfolioNameColInject } from '@/composables/usePortfolioNameCol'

// Issue #2470: the drag / keyboard handle on the right edge of the Session header cell. It acts only on the
// column width: every event stops here (a handle inside the header can never select, open, sort, pan or zoom;
// the time gestures are bound to the track cells only) and `touch-action: none` keeps a phone drag from
// scrolling the grid.
const col = usePortfolioNameColInject()
const el = ref(null)
const now = computed(() => col?.current() ?? 0)
const bounds = computed(() => (col ? (void col.cssWidth.value, col.bounds()) : { min: 0, max: 0 }))

let drag = null
let moved = false
let raf = 0
let pending = null
function flush() { raf = 0; if (pending !== null) { col.setLive(pending); pending = null } }
function onDown(e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  el.value?.focus?.({ preventScroll: true })
  try { el.value.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
  col.begin()
  moved = false
  drag = { id: e.pointerId, x: e.clientX, w: col.current() }
}
function onMove(e) {
  if (!drag || e.pointerId !== drag.id) return
  e.stopPropagation()
  pending = drag.w + (e.clientX - drag.x)
  moved = true
  if (!raf) raf = requestAnimationFrame(flush)
}
function onUp(e) {
  if (!drag || e.pointerId !== drag.id) return
  e.stopPropagation()
  if (raf) { cancelAnimationFrame(raf); raf = 0 }
  if (pending !== null) { col.setLive(pending); pending = null }
  try { el.value.releasePointerCapture(e.pointerId) } catch { /* already released */ }
  drag = null
  if (moved) col.commit()
  else col.cancel()
}
onBeforeUnmount(() => { if (raf) cancelAnimationFrame(raf) })

function onKey(e) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const step = e.shiftKey ? 64 : 16
  let next = null
  if (e.key === 'ArrowLeft') next = col.current() - step
  else if (e.key === 'ArrowRight') next = col.current() + step
  else if (e.key === 'Home') next = col.bounds().min
  else if (e.key === 'End') next = col.bounds().max
  else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); col.reset(); return }
  else return
  e.preventDefault()
  e.stopPropagation()
  col.setNow(next)
}
</script>

<style scoped>
.pf-resizer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 3;
  width: 12px;
  display: flex;
  justify-content: flex-end;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
}
.pf-resizer-line { width: 2px; height: 100%; background: transparent; }
.pf-resizer:hover .pf-resizer-line,
.pf-resizer-active .pf-resizer-line { background: var(--pf-accent); }
.pf-resizer:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
@media (pointer: coarse) {
  .pf-resizer { width: 24px; }
  .pf-resizer-line { background: var(--pf-line); }
}
</style>
