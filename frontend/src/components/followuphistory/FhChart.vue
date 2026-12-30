<template>
  <figure class="fh-chart" :data-testid="testid">
    <ul class="fh-legend" :aria-label="`Legend of ${title}`" data-testid="fh-legend">
      <li v-for="(s, i) in series" :key="s.key" class="fh-legend-item">
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <rect x="1.5" y="1.5" width="11" height="11" :class="`fh-s${i}`" :data-shape="s.shape" />
        </svg>
        <span>{{ s.label }}: <b>{{ totals[i] }}</b></span>
      </li>
    </ul>
    <div ref="box" class="fh-chart-box">
      <svg :width="w" :height="H" :viewBox="`0 0 ${w} ${H}`" role="group" :aria-label="title" class="fh-svg">
        <g class="fh-grid" aria-hidden="true">
          <template v-for="t in ticks" :key="t">
            <line :x1="PAD.l" :x2="w - PAD.r" :y1="y(t)" :y2="y(t)" />
            <text :x="PAD.l - 4" :y="y(t) + 4" text-anchor="end">{{ t }}</text>
          </template>
        </g>
        <g
          v-for="(d, i) in days" :key="d.date" :ref="(el) => { cols[i] = el }" class="fh-day" :class="{ 'fh-active': active === i }"
          role="img" :tabindex="tabIdx === i ? 0 : -1" :aria-label="dayName(d, series)" :data-testid="`fh-day-${d.date}`"
          @pointerenter="active = i" @pointerleave="active = null" @focus="onFocus(i)" @blur="active = null" @click="onFocus(i)" @keydown="onKey($event, i)"
        >
          <rect class="fh-hit" :x="x(i)" :y="PAD.t" :width="slot" :height="plotH" />
          <rect
            v-for="(s, si) in series" :key="s.key" :class="`fh-bar fh-s${si}`" :data-shape="s.shape"
            :x="barX(i, si)" :y="y(d[s.key] || 0)" :width="barW" :height="Math.max(0, y(0) - y(d[s.key] || 0))" aria-hidden="true"
          />
        </g>
        <g class="fh-xl" aria-hidden="true">
          <text v-for="i in labelIdx" :key="i" :x="x(i) + slot / 2" :y="H - 6" text-anchor="middle">{{ shortDate(days[i].date) }}</text>
        </g>
      </svg>
    </div>
    <div class="fh-readout-row">
      <button type="button" class="fh-btn fh-step" :aria-label="`Previous day of ${title}`" :disabled="!days.length" data-testid="fh-chart-prev" @click="step(-1)">‹</button>
      <p class="fh-readout" data-testid="fh-readout">{{ readout }}</p>
      <button type="button" class="fh-btn fh-step" :aria-label="`Next day of ${title}`" :disabled="!days.length" data-testid="fh-chart-next" @click="step(1)">›</button>
    </div>
    <details class="fh-table-wrap">
      <summary class="fh-link">Show as table</summary>
      <table class="fh-table" :aria-label="`${title}, per day`">
        <thead><tr><th scope="col">Day</th><th v-for="s in series" :key="s.key" scope="col">{{ s.label }}</th></tr></thead>
        <tbody>
          <tr v-for="d in days" :key="d.date"><th scope="row">{{ shortDate(d.date) }}</th><td v-for="s in series" :key="s.key">{{ d[s.key] || 0 }}</td></tr>
        </tbody>
      </table>
    </details>
  </figure>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { dayName, shortDate } from '@/utils/followupHistory'

// Issue #2675: a per-day bar chart of two series. Meaning is never colour alone: the second series is outlined (hollow), the legend shows
// both shapes with their totals, every day is a focusable group with its own accessible name (one Tab stop, arrow keys move), and the
// values show on hover AND focus in the readout line (also reachable by the step buttons on touch) and in the table.
const props = defineProps({
  title: { type: String, required: true },
  days: { type: Array, required: true }, // [{date, ...series keys}]
  series: { type: Array, required: true }, // [{key, label, short, shape}]
  testid: { type: String, default: 'fh-chart' },
})
const H = 150
const PAD = { l: 30, r: 6, t: 8, b: 24 }
const box = ref(null)
const w = ref(320)
const cols = []
const active = ref(null)
const tabIdx = ref(0)
let ro = null
onMounted(() => {
  const measure = () => { const cw = box.value?.clientWidth; if (cw > 80) w.value = cw }
  measure()
  if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(measure); ro.observe(box.value) }
})
onBeforeUnmount(() => ro?.disconnect())

const plotH = H - PAD.t - PAD.b
const plotW = computed(() => w.value - PAD.l - PAD.r)
const slot = computed(() => plotW.value / Math.max(1, props.days.length))
const barW = computed(() => Math.max(2, Math.min(18, slot.value * 0.38)))
const peak = computed(() => Math.max(1, ...props.days.flatMap((d) => props.series.map((s) => d[s.key] || 0))))
const top = computed(() => (peak.value <= 4 ? peak.value : Math.ceil(peak.value / 4) * 4))
const ticks = computed(() => (top.value <= 4 ? [...Array(top.value + 1).keys()] : [0, top.value / 2, top.value]))
const y = (v) => PAD.t + plotH - (v / top.value) * plotH
const x = (i) => PAD.l + i * slot.value
const barX = (i, si) => x(i) + slot.value / 2 - (props.series.length * barW.value) / 2 + si * barW.value
const labelIdx = computed(() => {
  const k = Math.max(1, Math.ceil(46 / slot.value))
  return props.days.map((_, i) => i).filter((i) => (props.days.length - 1 - i) % k === 0)
})
const totals = computed(() => props.series.map((s) => props.days.reduce((n, d) => n + (d[s.key] || 0), 0)))
const readout = computed(() => {
  if (active.value != null && props.days[active.value]) return dayName(props.days[active.value], props.series)
  return `Whole period: ${props.series.map((s, i) => `${totals.value[i]} ${s.short}`).join(', ')}. Hover or focus a day for its values.`
})

function onFocus(i) { active.value = i; tabIdx.value = i }
function step(dir) {
  const n = props.days.length
  if (!n) return
  const next = Math.min(n - 1, Math.max(0, (active.value ?? (dir > 0 ? -1 : n)) + dir))
  active.value = next
  tabIdx.value = next
}
function onKey(e, i) {
  const n = props.days.length
  const to = e.key === 'ArrowRight' ? Math.min(n - 1, i + 1) : e.key === 'ArrowLeft' ? Math.max(0, i - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null
  if (to == null) return
  e.preventDefault()
  tabIdx.value = to
  nextTick(() => cols[to]?.focus())
}
</script>

<style scoped>
.fh-chart { margin: 8px 0 0; min-width: 0; }
.fh-legend { list-style: none; margin: 0 0 4px; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12px; }
.fh-legend-item { display: inline-flex; align-items: center; gap: 6px; }
.fh-chart-box { width: 100%; min-width: 0; }
.fh-svg { display: block; max-width: 100%; overflow: visible; }
.fh-grid line { stroke: var(--pf-grid); stroke-width: 1; }
.fh-grid text, .fh-xl text { fill: var(--pf-muted); font-size: 10px; }
.fh-hit { fill: transparent; }
.fh-day { outline: none; cursor: default; }
.fh-day.fh-active .fh-hit { fill: var(--pf-accent-soft); }
.fh-day:focus-visible .fh-hit { stroke: var(--pf-accent); stroke-width: 2; }
.fh-s0 { fill: var(--pf-accent); stroke: var(--pf-accent); stroke-width: 1; }
.fh-s1 { fill: var(--pf-card); stroke: var(--pf-st-processing); stroke-width: 2; }
.fh-bar { shape-rendering: crispEdges; }
.fh-readout-row { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.fh-readout { flex: 1 1 auto; margin: 0; min-width: 0; font-size: 12px; color: var(--pf-text); overflow-wrap: anywhere; }
.fh-step { flex: none; min-width: 28px; padding: 0 8px; }
.fh-table-wrap { margin-top: 4px; font-size: 12px; }
.fh-table { width: 100%; border-collapse: collapse; margin-top: 4px; font-size: 12px; }
.fh-table th, .fh-table td { text-align: left; padding: 2px 6px; border-top: 1px solid var(--pf-line); font-weight: 400; }
.fh-table thead th { font-weight: 600; }
</style>
