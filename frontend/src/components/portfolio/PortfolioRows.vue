<template>
  <div
    ref="grid"
    class="pf-grid"
    role="treegrid"
    aria-label="Portfolio sessions"
    :aria-rowcount="nav.rowCount.value"
    data-testid="portfolio-rows"
    :aria-busy="stints.loadingRanges.length ? 'true' : null"
    :class="{ 'pf-dragging': gestures.dragging.value, 'pf-compact': density === 'compact', 'pf-resizing': nameCol.resizing.value }"
    :style="gridStyle"
    v-on="nameTip.handlers"
    @keydown="nav.onKeydown"
    @focusin="nav.onFocusin"
    @scroll.passive="onScroll"
    @pointermove="onPointer"
    @pointerleave="onLeave"
  >
    <PortfolioTrackDefs />
    <PortfolioRowsHeader />
    <div v-if="model.filtered && model.shown === 0" class="pf-empty" role="status" data-testid="portfolio-empty">
      <span class="pf-empty-text">No sessions match</span>
      <button type="button" class="pf-empty-clear" data-testid="portfolio-empty-clear" @click="filters.clear()">Clear</button>
    </div>
    <template v-for="row in model.rows" :key="row.key">
      <PortfolioGroupRow v-if="row.type === 'group'" :row="row" :now-ms="trackNow" :child-entries="childEntries(row)" @toggle="toggle" />
      <PortfolioSessionRow
        v-else
        :row="row"
        :now-ms="trackNow"
        :since-ms="sinceFor(row.session)"
        :entry="entryOf(row.id)"
        @toggle="toggle"
      />
    </template>
    <div v-if="viewOptions.grouping.value === 'global' && actions.enabled" class="pf-new-group">
      <button type="button" class="pf-new-group-btn" data-testid="portfolio-new-global-group" @click="actions.newGlobalGroup({ returnFocus: $event.currentTarget })">+ New global group…</button>
    </div>
    <div class="pf-track-overlay" aria-hidden="true" data-testid="portfolio-track-overlay">
      <span v-for="t in ticks" :key="t.t" class="pf-ov-line" :style="{ left: `${t.x}px` }" />
      <PortfolioWindowStatus :scale="scale" :loading="stints.loadingRanges" :failed="stints.failedRanges" :too-large="stints.tooLargeRanges" />
      <span v-if="nowInside" class="pf-ov-now" :style="{ left: `${nowX}px` }" data-testid="portfolio-now-line" />
    </div>
    <p class="pf-sr-only" role="status" data-testid="portfolio-loading-status">{{ loadingText }}</p>
    <PortfolioStintTooltip ref="tip" />
    <PortfolioNameTip ref="nameTipComp" />
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { makeComparator } from '@/utils/portfolioSort'
import { usePortfolioViewOptionsInject } from '@/composables/usePortfolioViewOptions'
import { buildPortfolioRows } from '@/utils/portfolioHierarchy'
import { usePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { usePortfolioFiltersInject } from '@/composables/usePortfolioFilters'
import { makeSessionFilter } from '@/utils/portfolioFilter'
import { sessionCustomGroupKey, sessionGlobalGroupKey } from '@/utils/portfolioGrouping'
import { usePortfolioTimeView } from '@/composables/usePortfolioTimeView'
import { usePortfolioWindowLoader } from '@/composables/usePortfolioWindowLoader'
import { usePortfolioTimeGestures } from '@/composables/usePortfolioTimeGestures'
import { formatRangeText } from '@/utils/portfolioView'
import { usePortfolioSelection } from '@/composables/usePortfolioSelection'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { usePortfolioStatusSince } from '@/composables/usePortfolioStatusSince'
import { usePollingStore } from '@/stores/polling'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { usePortfolioLiveStints } from '@/composables/usePortfolioLiveStints'
import { createPortfolioNameCol } from '@/composables/usePortfolioNameCol'
import { usePortfolioNameTip } from '@/composables/usePortfolioNameTip'
import { providePortfolioTrack } from '@/composables/usePortfolioTrack'
import { axisTicks, openStintStart, TRACK_METRICS } from '@/utils/portfolioTimeline'
import { displayStatus } from '@/utils/portfolioStatus'
import { createPortfolioGridNav } from '@/composables/usePortfolioGridNav'
import PortfolioRowsHeader from './PortfolioRowsHeader.vue'
import PortfolioTrackDefs from './PortfolioTrackDefs.vue'
import PortfolioStintTooltip from './PortfolioStintTooltip.vue'
import PortfolioNameTip from './PortfolioNameTip.vue'
import PortfolioWindowStatus from './PortfolioWindowStatus.vue'
import PortfolioGroupRow from './PortfolioGroupRow.vue'
import PortfolioSessionRow from './PortfolioSessionRow.vue'

// Issue #2429 (Portfolio P2): rows for the timeline area. Everything is derived from the existing
// stores; no fetch, no polling. Sibling order follows the overview's agent sort (read-only).
const props = defineProps({
  scope: { type: String, default: 'all' },
  // Issue #2448: explicit override of the density (TRACK_METRICS key); normally the P7 view option.
  density: { type: String, default: null },
})
const projectStore = useProjectStore()
const sessionStore = useSessionStore()
const globalGroupsStore = useGlobalGroupsStore()
const viewOptions = usePortfolioViewOptionsInject()
const collapse = usePortfolioCollapse()
const collapsed = computed(() => collapse.collapsedFor(viewOptions.grouping.value))
const toggle = (key) => collapse.toggle(viewOptions.grouping.value, key)
const selection = usePortfolioSelection()
const actions = usePortfolioActionsInject()

const grid = ref(null)
// Issue #2470: Session column width (`--pf-name-w`: the header, group / session rows and the overlay all read it,
// so setting it once here keeps them aligned). Only set when the owner chose a width; the CSS holds the defaults.
const nameCol = createPortfolioNameCol({ gridEl: grid, viewOptions, selection })
const gridStyle = computed(() => ({
  '--pf-rows': model.value.rows.length,
  '--pf-track-w': `${trackPx.value}px`,
  '--pf-row-h': `${metrics.value.rowH}px`,
  ...(nameCol.cssWidth.value === null ? {} : { '--pf-name-w': `${nameCol.cssWidth.value}px` }),
}))

const allSessions = computed(() => Array.from(sessionStore.sessions.values()))
const { sinceMs } = usePortfolioStatusSince(() => allSessions.value)

// Issue #2436 (P4): timeline track. Stint base from GET /api/portfolio/stints (no polling), live
// overlay from the session store. Issue #2438 (P5): the time view (scale, server-aligned now, zoom / pan
// state) comes from usePortfolioTimeView (provided by PortfolioView, private when mounted standalone);
// the window loader turns view changes into stint requests, the gestures pan / zoom the view.
const stints = usePortfolioStintsStore()
const pollingStore = usePollingStore()
const timeView = usePortfolioTimeView()
const { nowMs: trackNow, scale, trackPx } = timeView
const density = computed(() => props.density ?? viewOptions.density.value)
const metrics = computed(() => TRACK_METRICS[density.value] ?? TRACK_METRICS.normal)
const ticks = computed(() => axisTicks(scale.value, trackNow.value, { visibleFromPx: timeView.viewport.value.visFromPx, visibleToPx: timeView.viewport.value.visToPx }))
providePortfolioTrack({
  scale, nowMs: trackNow, state: computed(() => stints.status), density, ticks,
})
const nowX = computed(() => scale.value.x(trackNow.value))
const nowInside = computed(() => nowX.value >= 0 && nowX.value <= trackPx.value)
const loadingText = computed(() => {
  const r = stints.loadingRanges[0]
  return r ? `Loading history for ${formatRangeText(r.from, r.to, { nowMs: trackNow.value })}` : ''
})
usePortfolioWindowLoader({ timeView, stints, scope: () => props.scope })
usePortfolioLiveStints(() => allSessions.value, stints)

const entryOf = (id) => stints.byId.get(id)
const childEntries = (groupRow) =>
  (groupRow.items || []).map((it) => entryOf(it.id)).filter(Boolean)
// AC22: label age = start of the open stint of the current status (survives a reload), else the
// page-observed transition / activity chain.
function sinceFor(session) {
  const key = displayStatus(session).key
  if (key === 'paused' || key === 'error') {
    const start = openStintStart(entryOf(session?.session_id), key)
    if (start !== null) return start
  }
  return sinceMs(session)
}

const tip = ref(null)
const nameTipComp = ref(null)
// Issue #2470: the full-name tooltip (hover / focus / long-press on a truncated name). The active row drops its
// native description title while the tip is up (PortfolioSessionRow reads `pfNameTipRow`).
const nameTip = usePortfolioNameTip(grid, nameTipComp)
provide('pfNameTipRow', nameTip.tipRowId)
function onLeave() { tip.value?.hide(); nameTip.hide() }
function onPointer(e) {
  if (gestures.dragging.value) { tip.value?.hide(); return }
  const el = e.target?.closest?.('[data-stint]')
  if (el) tip.value?.show(el.getAttribute('data-tip'), e.clientX, e.clientY)
  else tip.value?.hide()
}

let ro = null
function observeTrack() {
  const cell = grid.value?.querySelector('.pf-header-row .pf-cell-track')
  if (!cell) return
  const measure = () => {
    const w = cell.clientWidth
    if (w > 0) { timeView.setTrackPx(w); updateVisible(); nextTick(scrollToNow) }
  }
  measure()
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(measure)
    ro.observe(cell)
  }
}
function onVisible() { if (document.visibilityState === 'visible') stints.reconcile() }
onMounted(() => {
  observeTrack()
  nextTick(scrollToNow)
  document.addEventListener('visibilitychange', onVisible)
})
onBeforeUnmount(() => {
  ro?.disconnect()
  document.removeEventListener('visibilitychange', onVisible)
})
// Reconcile when the poll transport comes back (events may have been missed meanwhile).
watch(() => pollingStore.uiState, (next, prev) => {
  if (next === 'connected' && prev && prev !== 'connected' && prev !== 'idle' && prev !== 'connecting') stints.reconcile()
})
watch(() => stints.status, () => nextTick(scrollToNow))
watch(() => timeView.nowTick.value, () => { userScrolled = false; nextTick(scrollToNow) })

// Issue #2440: the Portfolio's own sort (independent of the overview's), with a stable id tie-break.
const compare = computed(() => makeComparator(viewOptions.sort.value, viewOptions.sortReversed.value))

// Issue #2439: status filter + search (null when inactive: the hierarchy path is untouched).
const filters = usePortfolioFiltersInject()
const rowFilter = computed(() =>
  makeSessionFilter({
    status: filters.status.value, query: filters.query.value, nowMs: trackNow.value,
    isUnread: (id) => sessionStore.isUnreviewed(id),
    customGroups: filters.groups.value,
    customGroupKeyOf: (s, g) => sessionCustomGroupKey(projectStore.projects.get(g?.id), s?.session_id),
    globalGroups: filters.globalGroups.value,
    globalGroupKeyOf: (s) => sessionGlobalGroupKey(s, globalGroupsStore.byId),
  })
)

const buildModel = (collapsedSet) =>
  buildPortfolioRows({
    projects: projectStore.orderedProjects,
    sessions: allSessions.value,
    scope: props.scope,
    collapsed: collapsedSet,
    compare: compare.value,
    isUnread: (id) => sessionStore.isUnreviewed(id),
    filter: rowFilter.value,
    grouping: viewOptions.grouping.value,
    globalGroups: globalGroupsStore.groups,
  })
const model = computed(() => buildModel(collapsed.value))
collapse.setRowsProvider(() => buildModel(new Set()).rows)
// Issue #2458: the selection controller reads the CURRENT model (range order, group members, shown ids) and,
// for "Select with children", the fully expanded rows, through this provider.
selection.setModelProvider?.(() => ({
  rows: model.value.rows, shownIds: model.value.shownIds, projectOf: model.value.projectOf,
  expandedRows: () => buildModel(new Set()).rows,
}))

watch(() => model.value.shown, (shown) => filters.reportMatches(shown), { immediate: true })

const gestures = usePortfolioTimeGestures(grid, timeView)
// The part of the track cell that shows between the sticky name and activity columns (phones scroll
// the columns natively under them; on a wide screen it is the whole cell).
function updateVisible() {
  const el = grid.value
  if (!el || !el.clientWidth) { timeView.setVisible(0, trackPx.value); return }
  const nameW = el.querySelector('.pf-header-row .pf-cell-name')?.offsetWidth ?? 0
  const actW = el.querySelector('.pf-header-row .pf-cell-activity')?.offsetWidth ?? 0
  timeView.setVisible(Math.max(0, el.scrollLeft), Math.min(trackPx.value, el.scrollLeft + el.clientWidth - nameW - actW))
}
// Default scroll (issue #2436): when the track is wider than the grid (phones), open on its right
// edge so "Now" and the recent stints are in view, unless the user has scrolled themselves.
let userScrolled = false
let lastProgrammatic = null
let lastLeft = 0
function scrollToNow() {
  const el = grid.value
  if (!el || userScrolled) return
  const max = el.scrollWidth - el.clientWidth
  if (max <= 0) return
  lastProgrammatic = max
  lastLeft = max
  el.scrollLeft = max
  updateVisible()
}
// Issue #2470: a Session width change moves the scroll range and the visible slice of the track. A grid that was
// at its right edge (the phone's default position) stays there; `userScrolled` is never touched by a resize.
watch(() => nameCol.cssWidth.value, () => {
  const el = grid.value
  const atEdge = !!el && el.scrollWidth - el.clientWidth > 0 && el.scrollWidth - el.clientWidth - el.scrollLeft <= 1
  nextTick(() => {
    const g = grid.value
    if (!g) return
    if (atEdge) {
      const max = g.scrollWidth - g.clientWidth
      lastProgrammatic = max
      lastLeft = max
      g.scrollLeft = max
    }
    updateVisible()
    if (!nameCol.resizing.value) nameTip.recheck()
  })
}, { flush: 'pre' })
function onScroll(e) {
  // vertical scrolling fires the same event: only a horizontal change is a user scroll
  nameTip.hide()
  updateVisible()
  const left = e.target.scrollLeft
  if (Math.abs(left - lastLeft) <= 1) return
  lastLeft = left
  if (lastProgrammatic !== null && Math.abs(e.target.scrollLeft - lastProgrammatic) <= 1) return
  userScrolled = true
}
// Keyboard rule (issue #2438): keys act only on the element that HAS focus (`e.target === element`). The
// row handler needs the focused element to be the row itself; the timeline region (the axis in the header)
// handles its own keys the same way, so the two never both fire. Issue #2487 (PR-3): one roving tab stop and
// navigation over the row MODEL (`usePortfolioGridNav`), not the DOM.
const nav = createPortfolioGridNav({
  rows: () => model.value.rows,
  grid,
  toggle,
  // PageUp / PageDown: one viewport of rows minus one (the sticky header takes 28 px)
  pageSize: () => Math.max(1, Math.floor(((grid.value?.clientHeight || 0) - 28) / metrics.value.rowH) - 1),
})
</script>

<style>
/* Shared row layout (unscoped on purpose: the header, group and session rows use one grid). */
.pf-grid {
  --pf-name-w: 320px;
  --pf-act-w: 124px;
  --pf-indent: 18px;
  --pf-track-min: 600px;
  position: relative;
  /* Issue #2436: the ONE scroller (both axes), so the sticky header and the sticky name/activity
     columns stick to a box that actually scrolls. */
  height: 100%;
  min-width: 0;
  overflow: auto;
  color: var(--pf-text);
}
.pf-grid .pf-row {
  display: grid;
  grid-template-columns: var(--pf-name-w) minmax(0, 1fr) var(--pf-act-w);
  align-items: stretch;
  height: var(--pf-row-h);
  width: max(100%, calc(var(--pf-name-w) + var(--pf-track-min) + var(--pf-act-w)));
  box-sizing: border-box;
  /* clip, not hidden: hidden would make the row the scroller its sticky cells stick to. */
  overflow: clip;
  font-size: 13px;
}
.pf-grid .pf-row { position: relative; }
.pf-grid .pf-header-row { position: sticky; top: 0; z-index: 3; }
.pf-grid .pf-row:focus-visible { outline: none; }
.pf-grid .pf-row:focus-visible::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
  border: 2px solid var(--pf-accent);
}
.pf-grid .pf-cell-track { position: relative; touch-action: pan-y; cursor: grab; }
.pf-grid.pf-dragging, .pf-grid.pf-dragging .pf-cell-track { cursor: grabbing; user-select: none; }
.pf-grid.pf-resizing, .pf-grid.pf-resizing * { cursor: col-resize; user-select: none; }
/* Issue #2470: a long-press on a name must not start the platform callout / text selection. */
@media (pointer: coarse) {
  .pf-grid [data-pf-name] { -webkit-touch-callout: none; user-select: none; }
}
.pf-grid .pf-sr-only {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.pf-grid .pf-track-overlay {
  position: absolute;
  left: var(--pf-name-w);
  top: 28px;
  width: var(--pf-track-w, 600px);
  height: calc(var(--pf-rows, 0) * var(--pf-row-h));
  z-index: 0;
  pointer-events: none;
  overflow: hidden;
}
.pf-grid .pf-ov-line { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--pf-grid); }
.pf-grid .pf-ov-now { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--pf-now); }
.pf-grid .pf-cell {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}
.pf-grid .pf-cell-name { position: sticky; left: 0; z-index: 2; padding: 0 6px 0 8px; box-shadow: 1px 0 0 var(--pf-line); }
.pf-grid .pf-cell-activity { position: sticky; right: 0; z-index: 2; justify-content: flex-end; padding: 0 10px 0 6px; box-shadow: -1px 0 0 var(--pf-line); }
.pf-grid .pf-empty {
  position: sticky;
  left: 0;
  width: max-content;
  max-width: 100%;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 16px 12px;
  font-size: 14px;
  color: var(--pf-muted);
}
.pf-grid .pf-empty-clear {
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  cursor: pointer;
}
.pf-grid .pf-new-group { position: sticky; left: 0; width: max-content; max-width: 100%; padding: 8px 12px; }
.pf-grid .pf-new-group-btn {
  position: relative;
  min-height: 32px;
  padding: 0 12px;
  border: 1px dashed var(--pf-line);
  border-radius: 6px;
  background: transparent;
  color: var(--pf-accent-btn);
  cursor: pointer;
}
.pf-grid .pf-new-group-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-grid .pf-empty-clear:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-grid .pf-check {
  flex: none;
  width: 32px;
  height: min(32px, var(--pf-row-h));
  margin: 0 -6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.pf-grid .pf-check input { width: 16px; height: 16px; margin: 0; accent-color: var(--pf-accent-btn); cursor: pointer; }
.pf-grid .pf-check input:disabled { cursor: default; }
.pf-grid .pf-check input:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-grid .pf-caret {
  flex: none;
  width: 32px;
  height: 32px;
  margin: 0 -8px 0 -8px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--pf-muted);
  cursor: pointer;
}
.pf-grid .pf-caret:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; border-radius: 4px; }
.pf-grid .pf-caret-glyph { display: inline-block; font-size: 14px; line-height: 1; }
.pf-grid .pf-caret-glyph.open { transform: rotate(90deg); }
.pf-grid .pf-caret-spacer { flex: none; width: 16px; }
/* Compact density (issue #2440): smaller type and glyphs; the caret keeps its 32 px wide target and the row itself stays the click target. */
.pf-grid.pf-compact .pf-row { font-size: 12px; }
.pf-grid.pf-compact .pf-caret-glyph { font-size: 12px; }
.pf-grid.pf-compact .pf-caret { height: var(--pf-row-h); }
@media (max-width: 767.98px) {
  .pf-grid { --pf-name-w: 168px; --pf-act-w: 100px; --pf-indent: 10px; }
  .pf-grid .pf-cell { gap: 4px; }
  .pf-grid .pf-cell-activity { padding-right: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  .pf-grid .pf-caret-glyph { transition: none; }
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-grid .pf-empty-clear { min-height: 44px; }
  .pf-grid .pf-new-group-btn::before { content: ''; position: absolute; inset: -6px -4px; }
  .pf-grid .pf-caret, .pf-grid .pf-check { width: 44px; }
  .pf-grid .pf-caret { margin: 0 -14px 0 -14px; }
  .pf-grid .pf-check { margin: 0 -10px; }
}
</style>
