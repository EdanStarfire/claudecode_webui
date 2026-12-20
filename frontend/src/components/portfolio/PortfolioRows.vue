<template>
  <div
    ref="grid"
    class="pf-grid"
    role="treegrid"
    aria-label="Portfolio sessions"
    data-testid="portfolio-rows"
    @keydown="onKeydown"
  >
    <PortfolioRowsHeader />
    <template v-for="row in model.rows" :key="row.key">
      <PortfolioGroupRow v-if="row.type === 'group'" :row="row" :now-ms="now" @toggle="toggle" />
      <PortfolioSessionRow
        v-else
        :row="row"
        :now-ms="now"
        :since-ms="sinceMs(row.session)"
        @toggle="toggle"
      />
    </template>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { compareAgents } from '@/utils/agentSort'
import { buildPortfolioRows } from '@/utils/portfolioHierarchy'
import { usePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { providePortfolioSelection } from '@/composables/usePortfolioSelection'
import { usePortfolioStatusSince } from '@/composables/usePortfolioStatusSince'
import PortfolioRowsHeader from './PortfolioRowsHeader.vue'
import PortfolioGroupRow from './PortfolioGroupRow.vue'
import PortfolioSessionRow from './PortfolioSessionRow.vue'

// Issue #2429 (Portfolio P2): rows for the timeline area. Everything is derived from the existing
// stores; no fetch, no polling. Sibling order follows the overview's agent sort (read-only).
const props = defineProps({
  scope: { type: String, default: 'all' },
})
const projectStore = useProjectStore()
const sessionStore = useSessionStore()
const uiStore = useUIStore()
const { collapsed, toggle } = usePortfolioCollapse()
const { now } = usePortfolioNow()
providePortfolioSelection()

const allSessions = computed(() => Array.from(sessionStore.sessions.values()))
const { sinceMs } = usePortfolioStatusSince(() => allSessions.value)

const compare = (a, b) => {
  const dir = uiStore.agentSortDirection === 'desc' ? -1 : 1
  return compareAgents(uiStore.agentSort, a, b, {
    nameOf: (s) => s.name,
    orderOf: (s) => s.order,
    idOf: (s) => s.session_id,
    lastActiveOf: (s) => (s.last_completion_at ? Date.parse(s.last_completion_at) : null),
  }, dir)
}

const model = computed(() =>
  buildPortfolioRows({
    projects: projectStore.orderedProjects,
    sessions: allSessions.value,
    scope: props.scope,
    collapsed: collapsed.value,
    compare,
    isUnread: (id) => sessionStore.isUnreviewed(id),
  })
)

const grid = ref(null)
function onKeydown(e) {
  const rowEl = e.target?.closest?.('[data-pf-row]')
  if (!rowEl || e.target !== rowEl) return
  const rows = Array.from(grid.value.querySelectorAll('[data-pf-row]'))
  const i = rows.indexOf(rowEl)
  if (e.key === 'ArrowDown' && rows[i + 1]) { e.preventDefault(); rows[i + 1].focus() }
  else if (e.key === 'ArrowUp' && rows[i - 1]) { e.preventDefault(); rows[i - 1].focus() }
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const expanded = rowEl.getAttribute('aria-expanded')
    if (expanded === null) return
    const want = e.key === 'ArrowRight' ? 'true' : 'false'
    if (expanded !== want) { e.preventDefault(); rowEl.querySelector('.pf-caret')?.click() }
  }
}
</script>

<style>
/* Shared row layout (unscoped on purpose: the header, group and session rows use one grid). */
.pf-grid {
  --pf-row-h: 34px;
  --pf-name-w: 320px;
  --pf-act-w: 124px;
  --pf-indent: 18px;
  min-width: 0;
  overflow-x: auto;
  color: var(--pf-text);
}
.pf-grid .pf-row {
  display: grid;
  grid-template-columns: var(--pf-name-w) minmax(0, 1fr) var(--pf-act-w);
  align-items: stretch;
  height: var(--pf-row-h);
  box-sizing: border-box;
  overflow: hidden;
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
.pf-grid .pf-cell {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}
.pf-grid .pf-cell-name { position: sticky; left: 0; z-index: 1; padding: 0 6px 0 8px; box-shadow: 1px 0 0 var(--pf-line); }
.pf-grid .pf-cell-activity { position: sticky; right: 0; z-index: 1; justify-content: flex-end; padding: 0 10px 0 6px; box-shadow: -1px 0 0 var(--pf-line); }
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
@media (max-width: 767.98px) {
  .pf-grid { --pf-name-w: 168px; --pf-act-w: 100px; --pf-indent: 10px; }
  .pf-grid .pf-cell { gap: 4px; }
  .pf-grid .pf-cell-activity { padding-right: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  .pf-grid .pf-caret-glyph { transition: none; }
}
</style>
