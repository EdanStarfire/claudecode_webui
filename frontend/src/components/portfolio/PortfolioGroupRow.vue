<template>
  <div
    class="pf-row pf-group-row"
    role="row"
    :tabindex="isActive ? 0 : -1"
    data-pf-row
    :data-pf-key="row.key"
    :aria-rowindex="nav.rowIndex(row.key)"
    data-testid="portfolio-group-row"
    :data-project-id="row.kind === 'status' || row.kind === 'global' ? null : row.id"
    :data-group-kind="row.kind || 'project'"
    :data-group-key="row.key"
    :aria-level="1"
    :aria-expanded="row.expanded ? 'true' : 'false'"
    :aria-label="ariaLabel"
    :data-selected="selection.active && selection.isSelected(row.key) ? 'true' : null"
    @click="$emit('toggle', row.key)"
    @keydown.enter.self.prevent="$emit('toggle', row.key)"
    @keydown.space.self.prevent="$emit('toggle', row.key)"
    @keydown.self="onMenuKey"
  >
    <div class="pf-cell pf-cell-name" role="gridcell">
      <label v-if="selection.active" class="pf-check" data-pf-no-open @click.stop>
        <input
          type="checkbox"
          :tabindex="isActive ? 0 : -1"
          :checked="check === 'all'"
          :indeterminate="check === 'some'"
          :disabled="row.items.length === 0"
          :aria-label="`Select ${shownName}`"
          data-pf-no-open
          data-testid="portfolio-group-check"
          :data-check-state="check"
          @click.stop="onCheck"
        >
      </label>
      <button
        type="button"
        class="pf-caret"
        :tabindex="isActive ? 0 : -1"
        data-testid="portfolio-caret"
        :aria-expanded="row.expanded ? 'true' : 'false'"
        :aria-label="`${row.expanded ? 'Collapse' : 'Expand'} ${shownName}`"
        @click.stop="$emit('toggle', row.key)"
      >
        <span class="pf-caret-glyph" :class="{ open: row.expanded }" aria-hidden="true">&#9656;</span>
      </button>
      <span class="pf-group-name" data-pf-name :data-name-tip="shownName">
        <template v-if="row.qualifier"><span class="pf-group-qual" data-testid="portfolio-group-qualifier">{{ row.qualifier }}</span><span class="pf-group-sep"> › </span><span class="pf-group-leaf" data-testid="portfolio-group-leaf">{{ row.name }}</span></template>
        <template v-else>{{ shownName }}</template>
      </span>
      <span class="pf-group-count" :title="countTitle" data-testid="portfolio-group-count">{{ row.sessionCount }}</span>
      <span v-if="row.cwd" class="pf-group-cwd" :title="row.cwd">{{ row.cwd }}</span>
      <PortfolioMenuButton
        v-if="hasMenu"
        ref="menuBtn"
        :menu-id="row.key"
        :tab-stop="isActive"
        :label="`Actions for ${shownName}`"
        :get-items="getItems"
        :on-select="onSelect"
      />
    </div>
    <div class="pf-cell pf-cell-track" role="gridcell">
      <PortfolioTrack kind="group" :child-entries="childEntries" />
    </div>
    <div class="pf-cell pf-cell-activity" role="gridcell">
      <template v-if="hasCounts || showUnread">
        <span v-if="showUnread" class="pf-sum pf-sum-unread" :title="`${row.unreadCount} unread`" data-testid="portfolio-sum-unread">
          <PortfolioStatusDot :status="idleStatus" unread />
          <span class="pf-sum-n">{{ row.unreadCount }}</span>
        </span>
        <span
          v-for="c in counts"
          :key="c.key"
          class="pf-sum"
          :class="`pf-sum-${c.key}`"
          :title="c.title"
          :data-testid="`portfolio-sum-${c.key}`"
        >
          <PortfolioStatusDot :status="c.status" />
          <span class="pf-sum-n">{{ c.n }}</span>
        </span>
      </template>
      <span v-else class="pf-recent" data-testid="portfolio-group-recent">{{ summary.recent }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, ref } from 'vue'
import { usePortfolioSelection } from '@/composables/usePortfolioSelection'
import { groupSummary } from '@/utils/portfolioLabels'
import { plural, pluralOf } from '@/utils/portfolioPlural'
import { displayStatus } from '@/utils/portfolioStatus'
import PortfolioStatusDot from './PortfolioStatusDot.vue'
import PortfolioTrack from './PortfolioTrack.vue'
import PortfolioMenuButton from './PortfolioMenuButton.vue'
import { usePortfolioGridNavInject } from '@/composables/usePortfolioGridNav'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { NO_PROJECT_ID } from '@/utils/portfolioScope'

// Issue #2429: project group row. A click anywhere on it toggles; the caret button toggles itself.
const props = defineProps({
  row: { type: Object, required: true },
  nowMs: { type: Number, required: true },
  childEntries: { type: Array, default: () => [] },
})
defineEmits(['toggle'])
const selection = usePortfolioSelection()
const actions = usePortfolioActionsInject()
const menuBtn = ref(null)
const nav = usePortfolioGridNavInject()
// Issue #2487: the roving tab stop; inner controls are Tab stops only on the active row.
const isActive = computed(() => nav.isActive(props.row.key))
// Issue #2441 (P8): project rows get the project menu, custom and global groups the group menu (#2552); status groups and the
// synthetic "No project" group have none.
const isProject = computed(() => (props.row.kind || 'project') === 'project' && !props.row.synthetic && props.row.id !== NO_PROJECT_ID)
const isCustom = computed(() => props.row.kind === 'custom' || props.row.kind === 'global')
const hasMenu = computed(() => actions.enabled && (isProject.value || (isCustom.value && !!actions.groupItems(props.row)?.length)))
const getItems = () => (isProject.value ? actions.projectItems(props.row.id) : actions.groupItems(props.row))
const onSelect = (key, ctx) => (isProject.value ? actions.runProject(key, props.row.id, ctx) : actions.runGroup(key, props.row, ctx))
function onMenuKey(e) {
  if (hasMenu.value && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) { e.preventDefault(); menuBtn.value?.openMenu() }
}
// Tri-state of the shown members (collapsed ones included, D6); a click selects all or, when all are
// already selected, deselects them. Re-synced afterwards because the native click resets `indeterminate`.
const check = computed(() => selection.stateOf(props.row.key))
function onCheck(e) {
  const el = e.target
  selection.toggleGroup(props.row.key)
  nextTick(() => { el.checked = check.value === 'all'; el.indeterminate = check.value === 'some' })
}
const shownName = computed(() => props.row.label || props.row.name)
const summary = computed(() => groupSummary(props.row.items, props.nowMs))
// Issue #2551: global group rows also count the unread sessions of the bucket; the count's tooltip gives the program-wide total.
const idleStatus = displayStatus({ state: 'active', is_processing: false })
const showUnread = computed(() => props.row.kind === 'global' && props.row.unreadCount > 0)
const shownTotal = computed(() => (typeof props.row.totalCount === 'number' ? props.row.totalCount : props.row.sessionCount))
const countTitle = computed(() => {
  const r = props.row
  if (r.kind !== 'global' || typeof r.programTotal !== 'number') return undefined
  if (r.programTotal === shownTotal.value) return plural(r.programTotal, 'session')
  return `${shownTotal.value} here, ${r.programTotal} in all projects`
})
const hasCounts = computed(() => summary.value.error + summary.value.paused + summary.value.processing > 0)
const counts = computed(() => {
  const s = summary.value
  return [
    { key: 'error', n: s.error, title: `${s.error} in error`, status: displayStatus({ state: 'error' }) },
    { key: 'paused', n: s.paused, title: `${s.paused} paused on you`, status: displayStatus({ state: 'paused' }) },
    { key: 'processing', n: s.processing, title: `${s.processing} processing`, status: displayStatus({ state: 'active', is_processing: true }) },
  ].filter((c) => c.n > 0)
})
const ariaLabel = computed(() => {
  const s = summary.value
  const filtered = typeof props.row.totalCount === 'number'
  const parts = [shownName.value, filtered ? pluralOf(props.row.sessionCount, props.row.totalCount, 'session') : plural(props.row.sessionCount, 'session')]
  if (s.error) parts.push(`${s.error} in error`)
  if (s.paused) parts.push(`${s.paused} paused on you`)
  if (s.processing) parts.push(`${s.processing} processing`)
  if (showUnread.value) parts.push(`${props.row.unreadCount} unread`)
  if (countTitle.value && props.row.programTotal !== shownTotal.value) parts.push(countTitle.value)
  if (!hasCounts.value && !showUnread.value) parts.push(`last activity ${s.recent}`)
  return parts.join(', ')
})
</script>

<style scoped>
.pf-group-row {
  cursor: pointer;
  background: var(--pf-panel);
  border-top: 1px solid var(--pf-line);
  font-weight: 600;
}
.pf-group-row .pf-cell-name,
.pf-group-row .pf-cell-activity { background: var(--pf-panel); }
.pf-group-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Issue #2440: a qualified custom label ("Project › Group") shortens the project part first; the project part collapses to one character before the group name starts to shrink. */
.pf-group-name:has(.pf-group-qual) { display: inline-flex; flex: 0 1 auto; }
.pf-group-qual { min-width: 2ch; flex: 0 1000 auto; overflow: hidden; text-overflow: ellipsis; }
.pf-group-sep { flex: none; white-space: pre; letter-spacing: -0.12em; }
.pf-group-leaf { flex: 0 1 auto; min-width: 6ch; overflow: hidden; text-overflow: ellipsis; }
.pf-group-count {
  flex: none;
  font-size: 11px;
  font-weight: 500;
  color: var(--pf-muted);
  padding: 0 6px;
  border: 1px solid var(--pf-line);
  border-radius: 9px;
}
.pf-group-cwd {
  min-width: 0;
  flex: 1 1 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--bs-font-monospace, monospace);
  font-size: 11px;
  font-weight: 400;
  color: var(--pf-muted);
}
.pf-sum { display: inline-flex; align-items: center; gap: 2px; margin-left: 6px; font-size: 12px; font-weight: 700; color: var(--pf-text); white-space: nowrap; }
.pf-recent { font-size: 12px; font-weight: 400; color: var(--pf-muted); }
@media (max-width: 767.98px) {
  .pf-group-cwd { display: none; }
  .pf-sum { margin-left: 2px; font-size: 11px; }
}
</style>
