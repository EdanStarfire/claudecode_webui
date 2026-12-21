<template>
  <div
    v-if="scale"
    class="pf-axis"
    role="group"
    tabindex="0"
    data-testid="portfolio-axis"
    data-pf-timeline-region
    :aria-label="`Timeline, ${timeView?.rangeText.value ?? ''}`"
    aria-describedby="pf-axis-help"
    @keydown="onKeydown"
  >
    <span id="pf-axis-help" class="pf-axis-help">Left and right arrow keys pan, plus and minus zoom, End jumps to now.</span>
    <span
      v-for="t in ticks"
      :key="t.t"
      class="pf-axis-tick"
      aria-hidden="true"
      data-testid="portfolio-axis-tick"
      :data-t="t.t"
      :style="{ left: `${t.x}px` }"
    >
      <span v-if="t.showLabel" class="pf-axis-label" :class="{ 'pf-axis-label-strong': t.strong }" data-testid="portfolio-axis-label">{{ t.label }}</span>
    </span>
    <span
      v-if="nowInside"
      class="pf-axis-now"
      aria-hidden="true"
      data-testid="portfolio-axis-now"
      :style="{ left: `${nowX}px` }"
    >Now</span>
  </div>
</template>

<script setup>
import { computed, inject } from 'vue'
import { usePortfolioTrack } from '@/composables/usePortfolioTrack'
import { PORTFOLIO_TIME_VIEW } from '@/composables/usePortfolioTimeView'
import { axisTicks } from '@/utils/portfolioTimeline'

// Issue #2436 (P4): adaptive tick labels and the "Now" label centered on the now line in the sticky
// header's track cell. Issue #2438 (P5): the axis is the focusable timeline REGION. Keys act only when
// the region itself has focus (e.target === the region), the row handler in PortfolioRows only when a
// row has focus, so a key never reaches both. Left/Right pan 25 % of the visible track, + / = zoom in,
// - zoom out, End jumps to now; combinations with Ctrl / Meta / Alt are left to the browser.
const ctx = usePortfolioTrack()
const timeView = inject(PORTFOLIO_TIME_VIEW, null)
const scale = computed(() => ctx?.scale.value ?? null)
const nowX = computed(() => (scale.value ? scale.value.x(ctx.nowMs.value) : 0))
const nowInside = computed(() => !!scale.value && nowX.value >= 0 && nowX.value <= scale.value.widthPx)
const ticks = computed(() => ctx?.ticks?.value ?? (scale.value ? axisTicks(scale.value, ctx.nowMs.value) : []))

const KEYS = {
  ArrowLeft: (tv) => tv.panFraction(-0.25),
  ArrowRight: (tv) => tv.panFraction(0.25),
  '+': (tv) => tv.zoomStep(1),
  '=': (tv) => tv.zoomStep(1),
  '-': (tv) => tv.zoomStep(-1),
  End: (tv) => tv.toNow(),
}
function onKeydown(e) {
  if (e.target !== e.currentTarget || !timeView) return
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const handler = KEYS[e.key]
  if (!handler) return
  e.preventDefault()
  handler(timeView)
}
</script>

<style scoped>
.pf-axis { position: relative; width: 100%; height: 100%; font-size: 11px; font-weight: 500; color: var(--pf-muted); }
.pf-axis:focus-visible { outline: none; }
.pf-axis:focus-visible::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
  border: 2px solid var(--pf-accent);
}
.pf-axis-help {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.pf-axis-tick { position: absolute; top: 0; bottom: 0; border-left: 1px solid var(--pf-grid-strong); }
.pf-axis-label { position: absolute; left: 3px; top: 50%; transform: translateY(-50%); white-space: nowrap; }
.pf-axis-label-strong { font-weight: 700; }
.pf-axis-now {
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%);
  font-weight: 700;
  color: var(--pf-text);
  white-space: nowrap;
}
</style>
