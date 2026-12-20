<template>
  <svg
    v-if="ctx && scale"
    ref="svgEl"
    class="pf-track-svg"
    :width="width"
    :height="height"
    aria-hidden="true"
    focusable="false"
    data-testid="portfolio-track"
    :data-kind="kind"
  >
    <template v-if="!active" />
    <line
      v-else-if="skeleton"
      class="pf-skel"
      x1="0" :x2="width" :y1="mid" :y2="mid"
      data-testid="portfolio-track-skeleton"
    />
    <template v-else>
      <line
        v-if="line"
        class="pf-lifeline"
        :class="{ 'pf-dotted': line.dotted }"
        :x1="line.x1" :x2="line.x2" :y1="mid" :y2="mid"
        :data-testid="line.dotted ? 'portfolio-lifeline-dotted' : 'portfolio-lifeline'"
      />
      <line
        v-if="tail"
        class="pf-quiet-tail"
        :x1="tail.x1" :x2="tail.x2" :y1="mid" :y2="mid"
        data-testid="portfolio-quiet-tail"
      />
      <template v-for="(r, i) in rects" :key="`${r.type}-${r.startMs}-${i}`">
        <rect
          class="pf-stint"
          :class="`pf-stint-${r.type}`"
          :x="r.x" :y="barY" :width="r.w" :height="barH"
          :style="rectStyle(r)"
          :data-type="r.type"
          :data-open="r.open ? 'true' : null"
          v-bind="r.w < HIT_MIN_PX ? {} : hitAttrs(r)"
        />
        <!-- tiny stints get a transparent, wider hover target (>= 8 px) -->
        <rect
          v-if="r.w < HIT_MIN_PX"
          class="pf-stint-hit"
          :x="Math.max(0, Math.min(r.x + r.w / 2 - HIT_MIN_PX / 2, width - HIT_MIN_PX))"
          :y="mid - 8" :width="HIT_MIN_PX" height="16"
          v-bind="hitAttrs(r)"
        />
        <rect
          v-if="r.type === 'error'"
          class="pf-stint-edge"
          :x="r.x" :y="barY" :width="r.w" height="2"
          data-testid="portfolio-error-edge"
        />
      </template>
      <g v-if="marker" class="pf-end-marker" :class="{ 'pf-track-pulse': pulses }" :transform="`translate(${marker.x} ${mid})`" data-testid="portfolio-end-marker" :data-shape="status.shape">
        <template v-if="unread">
          <circle r="9" class="pf-unread-edge" />
          <circle r="7.5" class="pf-unread-ring" />
          <circle r="6" class="pf-unread-edge" />
        </template>
        <circle v-if="status.shape === 'filled'" r="4.5" :style="fillStyle" />
        <circle v-else-if="status.shape === 'ring'" r="3.5" class="pf-m-ring" :style="strokeStyle" />
        <g v-else-if="status.shape === 'half'">
          <circle r="3.5" class="pf-m-ring" :style="strokeStyle" />
          <path d="M0 -4.5A4.5 4.5 0 0 1 0 4.5Z" :style="fillStyle" />
        </g>
        <path v-else-if="status.shape === 'triangle'" d="M0 -5.5L5.5 4.5H-5.5Z" :style="fillStyle" />
        <rect v-else x="-4" y="-4" width="8" height="8" :style="fillStyle" />
      </g>
    </template>
  </svg>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { hasRowObserver, observeRowVisibility, usePortfolioTrack } from '@/composables/usePortfolioTrack'
import { buildLifeline, drawRects, stintTooltip, unionStints } from '@/utils/portfolioTimeline'

// Issue #2436 (P4): the track cell of one row, a single inline <svg> (aria-hidden; the row's
// aria-label carries the text). Sessions: lifeline, quiet tail, stints, end marker. Groups: an
// 8 px combined bar (error > paused > processing) over a shared lifeline.
const props = defineProps({
  kind: { type: String, default: 'session' },
  entry: { type: Object, default: null },
  childEntries: { type: Array, default: () => [] },
  status: { type: Object, default: null },
  unread: { type: Boolean, default: false },
  createdMs: { type: Number, default: null },
  activityMs: { type: Number, default: null },
  live: { type: Boolean, default: false },
})
const ctx = usePortfolioTrack()
// Off-screen rows draw nothing (their computeds are never read, so they cost nothing either).
const svgEl = ref(null)
const active = ref(!hasRowObserver())
let unobserve = () => {}
onMounted(() => { unobserve = observeRowVisibility(svgEl.value, (v) => { active.value = v }) })
onBeforeUnmount(() => unobserve())
const scale = computed(() => ctx?.scale.value ?? null)
const nowMs = computed(() => ctx?.nowMs.value ?? 0)
const width = computed(() => Math.round(scale.value?.widthPx ?? 0))
const height = 34
const mid = height / 2
const isGroup = computed(() => props.kind === 'group')
const barH = computed(() => (isGroup.value ? 8 : 14))
const barY = computed(() => (height - barH.value) / 2)
const skeleton = computed(() => ctx?.state.value === 'loading' && !props.entry && !isGroup.value)

const clampX = (x) => Math.min(Math.max(x, 0), width.value)

const lifeline = computed(() => {
  if (isGroup.value) {
    const starts = props.childEntries.map((e) => e.firstSeenMs ?? e.createdMs).filter((v) => typeof v === 'number')
    if (!starts.length) return null
    return { startMs: Math.min(...starts), endMs: nowMs.value, dotted: false, quietTail: null }
  }
  const e = props.entry
  const l = buildLifeline({
    createdMs: e?.createdMs ?? props.createdMs,
    firstSeenMs: e?.firstSeenMs ?? null,
    // Unavailable data says nothing about lifecycle rows: draw the neutral solid line.
    hasLifecycle: e ? e.hasLifecycle : ctx?.state.value === 'unavailable',
    activityMs: props.activityMs,
    live: props.live,
    nowMs: nowMs.value,
  })
  return l
})
const line = computed(() => {
  const l = lifeline.value
  if (!l || !scale.value) return null
  const x1 = clampX(scale.value.x(l.startMs))
  const x2 = clampX(scale.value.x(l.endMs))
  return x2 > x1 || l.endMs === l.startMs ? { x1, x2: Math.max(x2, x1 + 0.5), dotted: l.dotted } : null
})
const tail = computed(() => {
  const q = lifeline.value?.quietTail
  if (!q || !scale.value) return null
  const x1 = clampX(scale.value.x(q.fromMs))
  const x2 = clampX(scale.value.x(q.toMs))
  return x2 > x1 ? { x1, x2 } : null
})

const stints = computed(() => {
  if (isGroup.value) {
    return unionStints(props.childEntries.map((e) => e.stints), scale.value.pxPerMs, nowMs.value)
  }
  return props.entry?.stints ?? []
})
const rects = computed(() => (scale.value ? drawRects(stints.value, scale.value, nowMs.value) : []))

const marker = computed(() => {
  if (isGroup.value || !props.status || !scale.value) return null
  const end = lifeline.value ? lifeline.value.endMs : nowMs.value
  return { x: Math.min(Math.max(scale.value.x(end), 9), Math.max(width.value - 9, 9)) }
})
const pulses = computed(() => ['processing', 'paused', 'starting'].includes(props.status?.key))
const fillStyle = computed(() => ({ fill: `var(${props.status?.token})` }))
const strokeStyle = computed(() => ({ stroke: `var(${props.status?.token})` }))

function rectStyle(r) {
  const token = `var(--pf-st-${r.type})`
  if (r.type === 'processing') return { fill: token, stroke: token }
  return { fill: `url(#pf-pat-${r.type})`, stroke: token }
}
const HIT_MIN_PX = 8
function hitAttrs(r) {
  return {
    'data-stint': '',
    'data-type': r.type,
    'data-count': r.count,
    'data-open': r.open ? 'true' : null,
    'data-tip': tipText(r),
  }
}
function tipText(r) {
  return stintTooltip(r, { nowMs: nowMs.value })
}
</script>

<style scoped>
.pf-track-svg { display: block; position: absolute; left: 0; top: 0; }
.pf-lifeline { stroke: var(--pf-muted); stroke-width: 1.5; }
.pf-lifeline.pf-dotted { stroke-width: 2; stroke-linecap: round; stroke-dasharray: 0.1 4; }
.pf-quiet-tail { stroke: var(--pf-muted); stroke-width: 1; stroke-dasharray: 6 4; opacity: 0.55; }
.pf-skel { stroke: var(--pf-line); stroke-width: 2; opacity: 0.7; }
.pf-stint { stroke-width: 1; pointer-events: all; }
.pf-stint-hit { fill: transparent; pointer-events: all; }
.pf-stint-edge { fill: var(--pf-text); pointer-events: none; }
.pf-m-ring { fill: none; stroke-width: 2; }
.pf-unread-ring { fill: none; stroke: var(--pf-st-unread); stroke-width: 2; }
.pf-unread-edge { fill: none; stroke: var(--pf-st-unread-edge); stroke-width: 1; }
@media (prefers-reduced-motion: no-preference) {
  .pf-track-pulse { animation: pf-track-pulse 1.6s ease-in-out infinite; }
  @keyframes pf-track-pulse { 50% { opacity: 0.45; } }
}
</style>
