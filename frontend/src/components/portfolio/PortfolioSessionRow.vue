<template>
  <div
    ref="rowEl"
    class="pf-row pf-session-row"
    :class="{ 'pf-muted-row': status.muted }"
    role="row"
    :tabindex="isActive ? 0 : -1"
    data-pf-row
    :data-pf-key="row.key"
    :aria-rowindex="nav.rowIndex(row.key)"
    data-testid="portfolio-session-row"
    :data-session-id="row.id"
    :data-status="status.key"
    :aria-level="row.level ?? row.depth + 1"
    :aria-expanded="row.hasChildren ? (row.expanded ? 'true' : 'false') : null"
    :aria-label="ariaLabel"
    :title="tipRowId === row.id ? undefined : tooltip"
    :data-turn-open="turnOpen ? 'true' : null"
    :aria-current="turnOpen ? 'true' : null"
    :data-selected="selection.active && selection.isSelected(row.key) ? 'true' : null"
    :data-select-mode="selection.active ? 'true' : null"
    :aria-selected="selection.active ? (selection.isSelected(row.key) ? 'true' : 'false') : null"
    @click="onClick"
    @keydown.enter.self.prevent="activate"
    @keydown.space.self.prevent="activate"
    @keydown.self="onMenuKey"
  >
    <div class="pf-cell pf-cell-name" role="gridcell" :style="{ paddingLeft: `calc(8px + ${row.depth - 1} * var(--pf-indent))` }">
      <label v-if="selection.active" class="pf-check" data-pf-no-open @click.stop>
        <input
          type="checkbox"
          :tabindex="isActive ? 0 : -1"
          :checked="selection.isSelected(row.key)"
          :aria-label="`Select ${name}`"
          data-pf-no-open
          data-testid="portfolio-row-check"
          @click.stop="onCheck"
        >
      </label>
      <button
        v-if="row.hasChildren"
        type="button"
        class="pf-caret"
        :tabindex="isActive ? 0 : -1"
        data-testid="portfolio-caret"
        :aria-expanded="row.expanded ? 'true' : 'false'"
        :aria-label="`${row.expanded ? 'Collapse' : 'Expand'} ${name}`"
        @click.stop="$emit('toggle', row.key)"
      >
        <span class="pf-caret-glyph" :class="{ open: row.expanded }" aria-hidden="true">&#9656;</span>
      </button>
      <span v-else class="pf-caret-spacer" aria-hidden="true" />
      <PortfolioStatusDot :status="status" :unread="row.unread" />
      <span v-if="row.hasChildren" class="pf-crown" title="Has child sessions" aria-hidden="true">&#9819;</span>
      <span class="pf-name" data-pf-name :data-name-tip="name" :data-name-desc="tooltip">{{ name }}</span>
      <PortfolioSystemChip v-if="row.systemKind" quiet-on-phone />
      <span v-if="row.projectName" class="pf-chip pf-chip-project" :title="`Project: ${row.projectName}`" data-testid="portfolio-project-chip">{{ row.projectName }}</span>
      <span v-if="row.globalGroupName" class="pf-chip pf-chip-global" :title="`Global group: ${row.globalGroupName}`" data-testid="portfolio-global-chip">{{ row.globalGroupName }}</span>
      <span v-if="role" class="pf-role" :title="role">— {{ role }}</span>
      <button
        v-if="row.crossParent"
        type="button"
        class="pf-chip pf-chip-parent"
        data-pf-name
        data-tip-icon
        data-pf-no-open
        data-testid="portfolio-cross-parent"
        :data-name-tip="`Parent: ${row.crossParent.address}`"
        :aria-label="`Parent: ${row.crossParent.address}. Open its turn panel`"
        @click.stop="openCrossParent"
      ><span class="pf-chip-icon" aria-hidden="true">&#8593;</span><span class="pf-chip-text">Parent: {{ row.crossParent.address }}</span></button>
      <span
        v-if="row.crossChildren"
        class="pf-chip pf-chip-children"
        data-pf-name
        data-tip-icon
        data-tip-always
        data-testid="portfolio-cross-children"
        :data-name-tip="crossChildrenTip"
        :aria-label="crossChildrenTip"
        role="img"
      ><span class="pf-chip-icon" aria-hidden="true">&#8595; {{ row.crossChildren.length }}</span><span class="pf-chip-text">{{ row.crossChildren.length }} in other projects</span></span>
      <span v-if="row.hasChildren" class="pf-children" :title="`${row.childCount} direct, ${row.descendantCount} total descendants`">
        {{ row.childCount }}<span class="pf-children-word">{{ row.childCount === 1 ? ' child' : ' children' }}</span>
      </span>
      <PortfolioRunChip
        :session-id="row.id"
        :name="name"
        :entry="entry"
        :expanded="expandedRuns"
        :now-ms="nowMs"
        :tab-stop="isActive"
        @expand="(n) => toggleRun(n)"
        @collapse-all="stintsStore.collapseAllRuns(row.id)"
        @open-panel="(n) => openRunInPanel(n)"
      />
      <PortfolioMenuButton
        ref="menuBtn"
        :menu-id="`s:${row.id}`"
        :tab-stop="isActive"
        :label="`Actions for ${name}`"
        :get-items="() => actions.sessionItems(row.id)"
        :on-select="(key, ctx) => actions.runSession(key, row.id, ctx)"
      />
    </div>
    <div class="pf-cell pf-cell-track" role="gridcell">
      <PortfolioTrack
        kind="session"
        :entry="entry"
        :status="status"
        :unread="row.unread"
        :created-ms="parseMs(session.created_at)"
        :activity-ms="activityMs(session)"
        :live="status.key !== 'stopped'"
        :expanded-runs="expandedRuns"
        :tab-stop="isActive"
        @toggle-run="(n, shift) => (shift ? openRunInPanel(n) : toggleRun(n))"
      />
    </div>
    <div class="pf-cell pf-cell-activity" role="gridcell">
      <span class="pf-label" :class="{ 'pf-bold': label.bold }" :data-status-label="status.key" data-testid="portfolio-label">{{ label.text }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed, inject, nextTick, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { isInteractiveClick, usePortfolioSelection } from '@/composables/usePortfolioSelection'
import { displayStatus } from '@/utils/portfolioStatus'
import { activityMs, sessionLabel } from '@/utils/portfolioLabels'
import { stintSummary } from '@/utils/portfolioTimeline'
import PortfolioStatusDot from './PortfolioStatusDot.vue'
import PortfolioSystemChip from './PortfolioSystemChip.vue'
import PortfolioTrack from './PortfolioTrack.vue'
import PortfolioMenuButton from './PortfolioMenuButton.vue'
import PortfolioRunChip from './PortfolioRunChip.vue'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { usePortfolioGridNavInject } from '@/composables/usePortfolioGridNav'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'

// Issue #2429: session row. Row click opens the session (D7); the caret and any interactive child
// (button, link, input, [data-pf-no-open]) never do.
const props = defineProps({
  row: { type: Object, required: true },
  nowMs: { type: Number, required: true },
  sinceMs: { type: Number, default: null },
  entry: { type: Object, default: null },
})
defineEmits(['toggle'])
const router = useRouter()
const selection = usePortfolioSelection()
const actions = usePortfolioActionsInject()
const menuBtn = ref(null)
// Issue #2537: expanded earlier runs of this session live in the stints store, outside the base data
const stintsStore = usePortfolioStintsStore()
const expandedRuns = computed(() => stintsStore.runsById.get(props.row.id) ?? null)
// Issue #2548: Shift+click / Shift+Enter on a run segment (and the chip menu) read that run in the turn panel
function openRunInPanel(n) {
  if (actions.enabled) actions.turnPanel.openRunNumber(props.row.id, n, { opener: rowEl.value })
}
function toggleRun(n, forceOpen = false) {
  if (expandedRuns.value?.has(n) && !forceOpen) stintsStore.collapseRun(props.row.id, n)
  else stintsStore.expandRun(props.row.id, n)
}
const nav = usePortfolioGridNavInject()
// Issue #2487: the roving tab stop; inner controls are Tab stops only on the active row.
const isActive = computed(() => nav.isActive(props.row.key))
// Issue #2470: the row whose full-name tip is up drops its native description title (no double tooltips).
const tipRowId = inject('pfNameTipRow', ref(null))

const session = computed(() => props.row.session)
const status = computed(() => displayStatus(session.value))
const str = (v) => (typeof v === 'string' ? v : '')
const name = computed(() => str(session.value.name) || String(session.value.session_id))
const role = computed(() => str(session.value.role))
const label = computed(() =>
  sessionLabel({
    status: status.value.key,
    unread: props.row.unread,
    sinceMs: props.row.unread && !['paused', 'error', 'stopped'].includes(status.value.key)
      ? parseMs(session.value.last_completion_at) : props.sinceMs,
    nowMs: props.nowMs,
    quietSinceMs: activityMs(session.value),
  })
)
const tooltip = computed(() => str(session.value.latest_message).trim() || undefined)
const stintText = computed(() => stintSummary(props.entry?.stints, props.nowMs))
const runText = computed(() => (props.entry?.resetCount > 0 ? `, run ${props.entry.run}` : ''))
const ariaLabel = computed(
  () => `${name.value}, ${status.value.label}${props.row.unread ? ', unread' : ''}, ${label.value.text}${stintText.value ? `, ${stintText.value}` : ''}${runText.value}`
)

function parseMs(v) {
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? t : null
}
// Issue #2460 (P11): a row click opens the turn panel (the session itself stays in the menu / panel header);
// without an actions provider (standalone mounts) it still opens the session.
const rowEl = ref(null)
const crossChildNames = computed(() => (props.row.crossChildren || []).map((c) => c.address).join(', '))
const crossChildrenTip = computed(() => `${(props.row.crossChildren || []).length} in other projects: ${crossChildNames.value}`)
function openCrossParent() {
  if (actions.enabled && props.row.crossParent) actions.turnPanel.open(props.row.crossParent.id, { opener: rowEl.value })
}
const turnOpen = computed(() => !!actions.turnPanel?.state.open && actions.turnPanel.state.sessionId === props.row.id)
// Issue #2538 (AC3): a row that becomes the shown one without having been clicked (URL, the panel's own navigation) is scrolled into
// view, vertically only: a horizontal scroll would move the track under the sticky columns.
watch(turnOpen, (on) => {
  if (!on || actions.turnPanel?.getOpener?.() === rowEl.value) return
  nextTick(() => {
    const el = rowEl.value
    const g = el?.closest?.('.pf-grid')
    if (!g) return
    const head = g.querySelector('.pf-header-row')?.offsetHeight || 0
    const r = el.getBoundingClientRect()
    const gr = g.getBoundingClientRect()
    if (r.top < gr.top + head) g.scrollTop -= gr.top + head - r.top
    else if (r.bottom > gr.bottom) g.scrollTop += r.bottom - gr.bottom
  })
})
function open() {
  if (actions.enabled) actions.turnPanel.open(props.row.id, { opener: rowEl.value })
  else router.push({ name: 'session', params: { sessionId: props.row.id } })
}
// Shift+F10 / the ContextMenu key open the row's menu (the row itself must have focus).
function onMenuKey(e) {
  if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); menuBtn.value?.openMenu() }
}
// In select mode (D1) the row toggles its selection (shift = range) instead of opening; Open stays in the menu.
function activate(e) {
  if (selection.active) selection.toggle(props.row.id, { range: e.shiftKey })
  else open()
}
// The native toggle is kept (no preventDefault); the box is re-synced to the state afterwards, which only
// matters when a shift click leaves an already selected row selected.
function onCheck(e) {
  const el = e.target
  selection.toggle(props.row.id, { range: e.shiftKey })
  nextTick(() => { el.checked = selection.isSelected(props.row.key) })
}
function onClick(e) {
  if (isInteractiveClick(e)) return
  activate(e)
}
</script>

<style scoped>
/* --pf-row-bg is the row's background AND the end marker's halo (PortfolioTrack), so they cannot
   drift. A selected state (P9) only has to set it. */
.pf-session-row { --pf-row-bg: var(--pf-card); cursor: pointer; background: var(--pf-row-bg); border-top: 1px solid var(--pf-line); }
.pf-session-row:hover { --pf-row-bg: var(--pf-accent-soft); }
/* Selected (issue #2458): a stronger accent tint and a left bar; the checked checkbox is the non-colour indicator. */
.pf-session-row[data-selected='true'] { --pf-row-bg: color-mix(in srgb, var(--pf-accent) 26%, var(--pf-bg)); }
.pf-session-row[data-selected='true'] .pf-cell-name { box-shadow: inset 4px 0 0 var(--pf-accent), 1px 0 0 var(--pf-line); }
.pf-session-row[data-turn-open='true'] { --pf-row-bg: color-mix(in srgb, var(--pf-accent) 18%, var(--pf-bg)); }
.pf-session-row[data-turn-open='true'] .pf-cell-name { box-shadow: inset 4px 0 0 var(--pf-accent), 1px 0 0 var(--pf-line); }
.pf-session-row[data-select-mode] { user-select: none; }
.pf-session-row .pf-cell-name,
.pf-session-row .pf-cell-activity { background: var(--pf-row-bg); }
.pf-name { min-width: 6ch; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-muted-row .pf-name { color: var(--pf-muted); }
.pf-role,
.pf-children {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--pf-muted);
}
.pf-role { flex: 0 1 auto; }
/* Issue #2551: project chip (global grouping) and global group chip (project / status grouping). */
.pf-chip {
  min-width: 4ch;
  flex: 0 100 auto;
  max-width: 14ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0 6px;
  border: 1px solid var(--pf-line);
  border-radius: 9px;
  font-size: 11px;
  line-height: 16px;
  color: var(--pf-muted);
}
.pf-chip-global { border-style: dashed; }
.pf-session-row .pf-cell-name { container-type: inline-size; container-name: pfname; }
.pf-chip-parent { flex: none; max-width: none; overflow: visible; background: transparent; font: inherit; font-size: 11px; line-height: 16px; cursor: pointer; position: relative; color: var(--pf-text); }
.pf-chip-parent:hover,
.pf-chip-parent:focus-visible { border-color: var(--pf-text); }
.pf-chip-children { flex: none; max-width: none; overflow: visible; }
.pf-chip-icon { display: none; }
/* Too narrow for the full text (phones, a narrow Session column): icon only, the tip carries the text */
@container pfname (max-width: 420px) {
  .pf-chip-parent,
  .pf-chip-children { min-width: 0; max-width: none; flex: none; overflow: visible; padding: 0 7px; }
  .pf-chip-parent .pf-chip-text,
  .pf-chip-children .pf-chip-text { display: none; }
  .pf-chip-parent .pf-chip-icon,
  .pf-chip-children .pf-chip-icon { display: inline; font-weight: 600; }
}
@media (pointer: coarse) {
  .pf-chip-parent { min-width: 44px; text-align: center; }
  .pf-chip-parent::before { content: ''; position: absolute; inset: -14px -2px; }
}
.pf-children { flex: none; }
.pf-crown { flex: none; font-size: 13px; color: var(--pf-muted); }
.pf-label { font-size: 12px; color: var(--pf-muted); white-space: nowrap; }
.pf-label.pf-bold { font-weight: 700; color: var(--pf-text); }
@media (max-width: 767.98px) {
  .pf-role,
  .pf-crown,
  .pf-children-word,
  .pf-chip-global { display: none; }
  .pf-chip-project { max-width: 9ch; }
}
</style>
