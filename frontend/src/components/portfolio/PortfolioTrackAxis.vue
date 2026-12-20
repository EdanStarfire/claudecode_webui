<template>
  <div v-if="scale" class="pf-axis" data-testid="portfolio-axis" aria-hidden="true">
    <span
      v-for="t in ticks"
      :key="t.t"
      class="pf-axis-tick"
      :style="{ left: `${t.x}px` }"
    >
      <span v-if="t.showLabel" class="pf-axis-label" data-testid="portfolio-axis-label">{{ t.label }}</span>
    </span>
    <span class="pf-axis-now" :style="{ left: `${nowX}px` }" data-testid="portfolio-axis-now">Now</span>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { usePortfolioTrack } from '@/composables/usePortfolioTrack'
import { axisTicks } from '@/utils/portfolioTimeline'

// Issue #2436 (P4): day labels (local midnights) and the right-aligned "Now" label in the sticky
// header's track cell. Labels within 44 px of "Now" are dropped by axisTicks (AC2).
const ctx = usePortfolioTrack()
const scale = computed(() => ctx?.scale.value ?? null)
const ticks = computed(() => (scale.value ? axisTicks(scale.value, ctx.nowMs.value) : []))
const nowX = computed(() => (scale.value ? scale.value.x(ctx.nowMs.value) : 0))
</script>

<style scoped>
.pf-axis { position: relative; width: 100%; height: 100%; font-size: 11px; font-weight: 500; color: var(--pf-muted); }
.pf-axis-tick { position: absolute; top: 0; bottom: 0; border-left: 1px solid var(--pf-grid-strong); }
.pf-axis-label { position: absolute; left: 3px; top: 50%; transform: translateY(-50%); white-space: nowrap; }
.pf-axis-now {
  position: absolute;
  top: 50%;
  transform: translate(calc(-100% - 6px), -50%);
  font-weight: 700;
  color: var(--pf-text);
  white-space: nowrap;
}
</style>
