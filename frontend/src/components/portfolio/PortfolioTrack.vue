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
          :x="Math.max(0, Math.min(r.x + r.w / 2 - HIT_MIN_PX / 2, nowX - HIT_MIN_PX))"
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
      <g
        v-if="marker"
        class="pf-end-marker"
        :transform="`translate(${marker.x} ${mid})`"
        data-testid="portfolio-end-marker"
        :data-shape="marker.spec.shape ?? 'none'"
      >
        <circle v-if="marker.spec.pulse" class="pf-marker-pulse" :r="geo.pulse.r" :stroke-width="geo.pulse.stroke" :style="strokeStyle" data-testid="portfolio-marker-pulse" />
        <circle class="pf-marker-halo" :r="geo.halo" data-testid="portfolio-marker-halo" />
        <template v-if="marker.spec.unread">
          <circle :r="geo.unread.outer" class="pf-unread-edge" />
          <circle :r="geo.unread.ring" class="pf-unread-ring" :stroke-width="geo.unread.ringStroke" />
          <circle :r="geo.unread.inner" class="pf-unread-edge" />
        </template>
        <circle v-if="marker.spec.shape === 'filled'" :r="geo.filled" :style="fillStyle" />
        <circle v-else-if="marker.spec.shape === 'ring'" :r="geo.ring.r" class="pf-m-ring" :stroke-width="geo.ring.stroke" :style="strokeStyle" />
        <g v-else-if="marker.spec.shape === 'half'">
          <circle :r="geo.half.r" class="pf-m-ring" :stroke-width="geo.half.stroke" :style="strokeStyle" />
          <path :d="`M0 ${-geo.half.r}A${geo.half.r} ${geo.half.r} 0 0 1 0 ${geo.half.r}Z`" :style="fillStyle" />
        </g>
        <path v-else-if="marker.spec.shape === 'triangle'" class="pf-m-triangle" :d="trianglePath" :stroke-width="geo.triangle.haloStroke" :style="fillStyle" />
      </g>
    </template>
  </svg>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { hasRowObserver, observeRowVisibility, usePortfolioTrack } from '@/composables/usePortfolioTrack'
import { buildLifeline, drawRects, endMarkerSpec, markerGeometry, cullStints, mergePieces, stintTooltip, TRACK_METRICS, unionPieces } from '@/utils/portfolioTimeline'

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
const metrics = computed(() => TRACK_METRICS[ctx?.density?.value] ?? TRACK_METRICS.normal)
const height = computed(() => metrics.value.rowH)
const mid = computed(() => height.value / 2)
const isGroup = computed(() => props.kind === 'group')
const barH = computed(() => (isGroup.value ? 8 : metrics.value.barH))
const barY = computed(() => (height.value - barH.value) / 2)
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

// Group bar: the data-only union is cached per data / now (it does not depend on the scale), only the
// merge and the cull run per pan / zoom frame.
const pieces = computed(() => (isGroup.value ? unionPieces(props.childEntries.map((e) => e.stints), nowMs.value) : null))
const stints = computed(() => {
  if (isGroup.value) {
    const sc = scale.value
    const near = cullStints(pieces.value, { fromMs: sc.originMs, toMs: sc.t(sc.widthPx) }, sc.pxPerMs, nowMs.value)
    return mergePieces(near, sc.pxPerMs, nowMs.value)
  }
  return props.entry?.stints ?? []
})
const rects = computed(() => (scale.value ? drawRects(stints.value, scale.value, nowMs.value) : []))

const nowX = computed(() => scale.value?.x(nowMs.value) ?? 0)
const geo = computed(() => markerGeometry(metrics.value.marker))
const marker = computed(() => {
  if (isGroup.value || !props.status || !scale.value) return null
  const spec = endMarkerSpec({
    statusKey: props.status.key,
    shape: props.status.shape,
    unread: props.unread,
    lifeline: lifeline.value,
  })
  if (!spec) return null
  // Keep the whole marker (unread outer edge included) inside the track at the left end.
  const minX = geo.value.unread.outer + 1
  const rawX = scale.value.x(spec.atMs ?? nowMs.value)
  // Panned away: a marker wholly outside the cell is not drawn (it would pile up at the left edge).
  if (rawX < -geo.value.unread.outer || rawX > width.value + geo.value.unread.outer) return null
  return { spec, x: Math.round(Math.max(rawX, minX) * 100) / 100 }
})
const trianglePath = computed(() => `M${geo.value.triangle.points.map(([x, y]) => `${x} ${y}`).join('L')}Z`)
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
/* Above the grid's now-line overlay (z-index 0), below the sticky name/activity columns (2). */
.pf-track-svg { display: block; position: absolute; left: 0; top: 0; z-index: 1; }
.pf-lifeline { stroke: var(--pf-muted); stroke-width: 1.5; }
.pf-lifeline.pf-dotted { stroke-width: 2; stroke-linecap: round; stroke-dasharray: 0.1 4; }
.pf-quiet-tail { stroke: var(--pf-muted); stroke-width: 1; stroke-dasharray: 6 4; opacity: 0.55; }
.pf-skel { stroke: var(--pf-line); stroke-width: 2; opacity: 0.7; }
.pf-stint { stroke-width: 1; pointer-events: all; }
.pf-stint-hit { fill: transparent; pointer-events: all; }
.pf-stint-edge { fill: var(--pf-text); pointer-events: none; }
.pf-end-marker { pointer-events: none; }
/* The halo is the row's own background (--pf-row-bg: card at rest, accent-soft on hover), so the
   marker is separated from the stint and the now line under it. */
.pf-marker-halo { fill: var(--pf-row-bg, var(--pf-card)); }
.pf-m-triangle { stroke: var(--pf-row-bg, var(--pf-card)); stroke-linejoin: round; paint-order: stroke; }
.pf-m-ring { fill: none; }
.pf-marker-pulse { fill: none; opacity: 0.5; }
.pf-unread-ring { fill: none; stroke: var(--pf-st-unread); }
.pf-unread-edge { fill: none; stroke: var(--pf-st-unread-edge); stroke-width: 1; }
@media (prefers-reduced-motion: no-preference) {
  .pf-marker-pulse { animation: pf-track-pulse 1.8s ease-in-out infinite; }
  @keyframes pf-track-pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }
}
</style>
