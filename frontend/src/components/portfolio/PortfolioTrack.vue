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
      <rect
        v-for="(p, i) in placeholderPieces"
        :key="`past-${i}`"
        class="pf-run-past"
        :x="p.x" :y="barY" :width="p.w" :height="barH"
        data-testid="portfolio-run-placeholder"
      />
      <rect
        v-for="o in expandedOutlines"
        :key="`open-${o.run}`"
        class="pf-run-open"
        :x="o.x" :y="barY - 1" :width="o.w" :height="barH + 2"
        data-testid="portfolio-run-expanded"
      />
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
      <template v-for="r in expandedRects" :key="r.key">
        <rect
          class="pf-stint"
          :class="`pf-stint-${r.type}`"
          :x="r.x" :y="barY" :width="r.w" :height="barH"
          :style="rectStyle(r)"
          :data-type="r.type"
          data-testid="portfolio-run-stint"
          v-bind="r.w < HIT_MIN_PX ? {} : hitAttrs(r)"
        />
        <rect
          v-if="r.w < HIT_MIN_PX"
          class="pf-stint-hit"
          :x="Math.max(0, Math.min(r.x + r.w / 2 - HIT_MIN_PX / 2, width - HIT_MIN_PX))"
          :y="mid - 8" :width="HIT_MIN_PX" height="16"
          v-bind="hitAttrs(r)"
        />
      </template>
      <template v-for="t in ticks" :key="`tick-${t.atMs}`">
        <template v-if="t.boundary">
          <line class="pf-run-tick" :x1="t.x" :x2="t.x" :y1="barY - tickExt" :y2="barY + barH + tickExt" data-testid="portfolio-reset-tick" data-boundary="true" />
          <path class="pf-run-cap" :d="`M${t.x} ${barY - tickExt - capR}L${t.x + capR} ${barY - tickExt}L${t.x} ${barY - tickExt + capR}L${t.x - capR} ${barY - tickExt}Z`" />
        </template>
        <line v-else class="pf-run-tick-auto" :x1="t.x" :x2="t.x" :y1="mid - 4" :y2="mid + 4" data-testid="portfolio-reset-tick" data-boundary="false" />
        <rect class="pf-stint-hit" :x="t.x - 4" :y="mid - 11" width="8" height="22" data-stint :data-tip="t.tip" />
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
  <!-- Issue #2537: one real button per earlier-run segment (the svg is aria-hidden, so the controls live
       in a sibling layer; the layer itself never takes pointer events) -->
  <div
    v-if="ctx && scale && active && !skeleton && segmentButtons.length"
    class="pf-run-layer"
    :style="{ width: `${width}px`, height: `${height}px` }"
    role="group"
    aria-label="Earlier runs"
    data-testid="portfolio-run-layer"
  >
    <button
      v-for="b in segmentButtons"
      :key="b.run"
      type="button"
      class="pf-run-btn"
      :class="{ 'pf-run-btn-open': b.expanded, 'pf-run-btn-off': !b.expandable }"
      :style="{ left: `${b.x}px`, width: `${b.w}px`, top: `${barY}px`, height: `${barH}px` }"
      :tabindex="tabStop ? 0 : -1"
      :aria-label="b.aria"
      :aria-expanded="b.expanded ? 'true' : 'false'"
      :aria-busy="b.loading ? 'true' : null"
      :aria-disabled="b.expandable ? null : 'true'"
      data-pf-no-open
      data-stint
      :data-tip="b.tip"
      :data-run="b.run"
      data-testid="portfolio-run-segment"
      aria-keyshortcuts="Shift+Enter"
      @click.stop="$emit('toggle-run', b.run, $event.shiftKey)"
    />
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { hasRowObserver, observeRowVisibility, usePortfolioTrack } from '@/composables/usePortfolioTrack'
import { buildLifeline, drawRects, endMarkerSpec, markerGeometry, cullStints, mergePieces, stintTooltip, TRACK_METRICS, unionPieces } from '@/utils/portfolioTimeline'
import { currentRunStints, mergeTicks, placeholderSpan, runAria, runLabel, runSegments, tickTooltip } from '@/utils/portfolioRuns'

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
  // issue #2537: expanded earlier runs of this session (Map run number -> {status, stints, ...}); Tab stop only on the active row
  expandedRuns: { type: Object, default: null },
  tabStop: { type: Boolean, default: false },
})
// (run number, shiftKey): Shift opens the run in the turn panel (issue #2548)
defineEmits(['toggle-run'])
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
const pieces = computed(() => (isGroup.value ? unionPieces(props.childEntries.map((e) => currentRunStints(e)), nowMs.value) : null))
const stints = computed(() => {
  if (isGroup.value) {
    const sc = scale.value
    const near = cullStints(pieces.value, { fromMs: sc.originMs, toMs: sc.t(sc.widthPx) }, sc.pxPerMs, nowMs.value)
    return mergePieces(near, sc.pxPerMs, nowMs.value)
  }
  return currentRunStints(props.entry)
})
const rects = computed(() => (scale.value ? drawRects(stints.value, scale.value, nowMs.value) : []))

// ---- earlier runs (issue #2537) ----------------------------------------------------------------
const tickExt = computed(() => (ctx?.density?.value === 'compact' ? 2 : 3))
const capR = 2.5
const runSegs = computed(() => (isGroup.value || !props.entry || !scale.value ? [] : runSegments(props.entry, nowMs.value)))
const expandedOf = (run) => props.expandedRuns?.get?.(run) ?? null
const isReady = (run) => expandedOf(run)?.status === 'ready'
const xs = (ms) => clampX(scale.value.x(ms))
// the placeholder minus the segments that show their stints
const placeholderPieces = computed(() => {
  if (isGroup.value || !scale.value) return []
  const span = placeholderSpan(props.entry, nowMs.value)
  if (!span) return []
  const cuts = runSegs.value.filter((g) => isReady(g.run)).sort((a, b) => a.startMs - b.startMs)
  const pieces = []
  let from = span.startMs
  for (const c of cuts) {
    if (c.startMs > from) pieces.push({ startMs: from, endMs: c.startMs })
    from = Math.max(from, c.endMs)
  }
  if (span.endMs > from) pieces.push({ startMs: from, endMs: span.endMs })
  return pieces
    .map((p) => ({ x: xs(p.startMs), w: xs(p.endMs) - xs(p.startMs) }))
    .filter((p) => p.w > 0)
})
const expandedOutlines = computed(() => runSegs.value.filter((g) => expandedOf(g.run)).map((g) => ({ run: g.run, x: xs(g.startMs), w: Math.max(0, xs(g.endMs) - xs(g.startMs)) })).filter((o) => o.w > 0))
const expandedRects = computed(() => {
  if (!scale.value) return []
  const out = []
  for (const g of runSegs.value) {
    const r = expandedOf(g.run)
    if (r?.status !== 'ready') continue
    drawRects(r.stints, scale.value, nowMs.value).forEach((x, i) => out.push({ ...x, key: `run${g.run}-${x.type}-${x.startMs}-${i}` }))
  }
  return out
})
const ticks = computed(() => {
  const sc = scale.value
  if (isGroup.value || !sc || !props.entry?.resets?.length) return []
  const near = props.entry.resets.filter((r) => { const x = sc.x(r.atMs); return x >= -6 && x <= width.value + 6 })
  return mergeTicks(near, sc.pxPerMs).map((t) => ({ ...t, x: Math.round(sc.x(t.atMs) * 100) / 100, tip: tickTooltip(t) }))
})
const segmentButtons = computed(() => {
  const sc = scale.value
  if (!sc) return []
  const out = []
  for (const g of runSegs.value) {
    const x0 = Math.max(xs(g.startMs) + 4, 0)
    const x1 = Math.min(xs(g.endMs) - 4, width.value)
    if (x1 - x0 < 4) continue
    const run = { number: g.run, startMs: g.startMs, endMs: g.endMs }
    const exp = expandedOf(g.run)
    out.push({
      run: g.run, x: x0, w: x1 - x0, expandable: g.expandable, expanded: !!exp, loading: exp?.status === 'loading',
      aria: runAria(run, !!exp), tip: g.expandable ? `${runLabel(run)} (Shift+click: open in the turn panel)` : `${runLabel(run)} (older than 90 days, not shown on the timeline; Shift+click: open in the turn panel)`,
    })
  }
  return out
})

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
/* Earlier runs (issue #2537) */
.pf-run-past { fill: var(--pf-run-past); pointer-events: none; }
.pf-run-open { fill: none; stroke: var(--pf-run-tick); stroke-width: 1; stroke-dasharray: 3 2; pointer-events: none; }
.pf-run-tick { stroke: var(--pf-run-tick); stroke-width: 2; pointer-events: none; }
.pf-run-cap { fill: var(--pf-run-tick); pointer-events: none; }
.pf-run-tick-auto { stroke: var(--pf-run-tick); stroke-width: 1; opacity: 0.8; pointer-events: none; }
.pf-run-layer { position: absolute; left: 0; top: 0; z-index: 1; pointer-events: none; }
.pf-run-btn { position: absolute; padding: 0; margin: 0; border: 0; background: transparent; border-radius: 2px; cursor: pointer; pointer-events: auto; }
.pf-run-btn:hover { background: color-mix(in srgb, var(--pf-accent) 16%, transparent); }
.pf-run-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-run-btn-off { cursor: not-allowed; }
@media (pointer: coarse) { .pf-run-btn { min-height: 32px; margin-top: calc((100% - 32px) / 2); } }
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
