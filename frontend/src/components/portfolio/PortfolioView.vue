<template>
  <div class="pf-view" :class="{ 'pf-split': splitDocked }" :style="splitDocked ? { '--pf-split-w': `${panelW.width.value}px` } : null" data-testid="portfolio-view">
    <div v-if="noticeVisible" class="pf-notice" role="status" data-testid="portfolio-notice">
      <span class="pf-notice-text">Project not found — showing all projects.</span>
      <button type="button" class="pf-notice-dismiss" aria-label="Dismiss notice" @click="noticeVisible = false">&#215;</button>
    </div>
    <PortfolioControlBar v-if="loaded" class="pf-control-area" :counts="statusCounts" :total="counts.total" :grouping-label="viewOptions.groupingLabel.value" />
    <PortfolioStintsNotice
      class="pf-notice-area"
      :notice="stints.notice"
      @retry="stints.retry()"
      @dismiss="stints.dismissNotice()"
    />
    <main class="pf-timeline" data-testid="portfolio-timeline">
      <PortfolioRows v-if="showRows" :scope="resolved.scope" />
      <p v-else class="pf-placeholder">{{ placeholderText }}</p>
    </main>
    <PortfolioSelectionBar />
    <PortfolioConfirmBar />
    <div ref="bottom" class="pf-bottom">
      <PortfolioHistoryRebuild :rebuild="stints.historyRebuild" />
      <PortfolioFooter :total="counts.total" :processing="counts.processing" />
    </div>
    <PortfolioToasts />
    <PortfolioMenu />
    <PortfolioTurnPanel v-if="actions.turnPanel.state.open" />
  </div>
</template>

<script setup>
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { ALL_SCOPE, isProcessing, projectLocation, resolveScope, sessionsInScope } from '@/utils/portfolioScope'
import { globalGroupOptions } from '@/utils/portfolioGrouping'
import { countStatuses } from '@/utils/portfolioFilter'
import { collapseKeyExists } from '@/utils/portfolioPersist'
import PortfolioFooter from './PortfolioFooter.vue'
import PortfolioRows from './PortfolioRows.vue'
import PortfolioControlBar from './PortfolioControlBar.vue'
import PortfolioStintsNotice from './PortfolioStintsNotice.vue'
import PortfolioHistoryRebuild from './PortfolioHistoryRebuild.vue'
import PortfolioConfirmBar from './PortfolioConfirmBar.vue'
import PortfolioSelectionBar from './PortfolioSelectionBar.vue'
import PortfolioToasts from './PortfolioToasts.vue'
import PortfolioMenu from './PortfolioMenu.vue'
// Issue #2460: the turn panel is a lazy chunk, fetched on the first open
const PortfolioTurnPanel = defineAsyncComponent(() => import('./PortfolioTurnPanel.vue'))
import { providePortfolioActions } from '@/composables/usePortfolioActions'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { providePortfolioFilters } from '@/composables/usePortfolioFilters'
import { providePortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { providePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { providePortfolioTimeView } from '@/composables/usePortfolioTimeView'
import { usePortfolioHistoryRebuild } from '@/composables/usePortfolioHistoryRebuild'
import { createPortfolioSelection, providePortfolioSelection } from '@/composables/usePortfolioSelection'
import { providePortfolioEsc } from '@/composables/usePortfolioEsc'
import { usePortfolioPanelMode } from '@/composables/usePortfolioPanelMode'
import { usePortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'

// Issue #2428 (Portfolio P1): the page frame. Later stages fill the named grid areas:
//   notice (unknown project) / control (time controls, P5; P6 adds the left side) / notice / timeline / selection (P9) / footer.
// Everything here is computed over the existing stores: no polling, no fetches.
const route = useRoute()
const router = useRouter()
const projectStore = useProjectStore()
const sessionStore = useSessionStore()
const uiStore = useUIStore()
const stints = usePortfolioStintsStore()
// Issue 2437: bounded progress poll while a history rebuild runs.
usePortfolioHistoryRebuild(stints)
// Issue #2438: the time view (zoom / pan / range) is shared by the control bar and the rows.
const timeView = providePortfolioTimeView()
// Issue #2440 (P7): grouping / sort / density (per browser). Issue #2462: the collapse state is per browser too.
const viewOptions = providePortfolioViewOptions()
const collapse = providePortfolioCollapse()
// Issue #2458 (P9): ONE Esc listener for every dismissible layer (registered by the menu, confirmation bar,
// options panel, project list and select mode); a Bootstrap dialog (uiStore.activeModal) is left alone.
const esc = providePortfolioEsc({ isDialogOpen: () => !!uiStore.activeModal || !!document.querySelector('.modal.show') })

const loaded = computed(() => uiStore.appDataStatus === 'loaded')
// Issue #2462: once per visit, after the app data has loaded (never before, an empty store would wipe the state),
// forget collapse keys of projects / groups / sessions that no longer exist (checked against ALL of them, not the scope).
// Issue #2551: `gg:` keys are judged only once the global groups store has loaded too (it prunes again when that lands).
const globalGroupsStore = useGlobalGroupsStore()
watch([loaded, () => globalGroupsStore.loaded], ([ok, ggOk]) => {
  if (ok) {
    collapse.prune(collapseKeyExists({
      projects: projectStore.portfolioProjects, sessions: sessionStore.sessions, globalGroups: globalGroupsStore.groups, globalLoaded: ggOk,
    }))
  }
}, { immediate: true })
const resolved = computed(() =>
  resolveScope(route.query.project, projectStore.portfolioProjects, loaded.value)
)
// Issue #2439 (P6): status filter + search, instance state (cleared when the page unmounts, kept on scope change).
// Issue #2441 (P8): menus, toasts, the confirmation bar and the fleet operations (instance state).
const projectIdsInScope = computed(() => {
  const all = projectStore.portfolioOrderedProjects.filter((p) => (p.session_ids || []).length > 0).map((p) => p.project_id)
  return resolved.value.scope === ALL_SCOPE ? all : all.filter((id) => id === resolved.value.scope)
})
// One assignment feeds the footer counts, the rows and the status counts (footer == rows == counts).
const scopeSessions = computed(() =>
  sessionsInScope(resolved.value.scope, projectStore.portfolioProjects, sessionStore.sessions)
)
// Issue #2553: plus the global group filter; its options follow the scope sessions.
// Issue #2716: the project filter is the address (`?project=`), set through the router.
providePortfolioFilters(
  computed(() => globalGroupOptions(globalGroupsStore.groups, scopeSessions.value, resolved.value.scope)),
  {
    id: computed(() => resolved.value.scope),
    name: computed(() => projectStore.portfolioProjects.get(resolved.value.scope)?.name || ''),
    set(id) { if ((id || ALL_SCOPE) !== resolved.value.scope) router.push(projectLocation(id)) },
  },
)
// Issue #2458 (P9): selection (instance state, cleared when the page unmounts). Selected ids that leave the
// page scope (deleted, other scope) are pruned; ids a filter merely hides stay.
const selection = createPortfolioSelection({
  sessionOf: (id) => sessionStore.getSession(id),
  isUnread: (id) => sessionStore.isUnreviewed(id),
  liveIds: () => scopeSessions.value.map((s) => s.session_id),
})
const actions = providePortfolioActions({
  getScope: () => resolved.value.scope,
  getProjectIds: () => projectIdsInScope.value,
  selection,
  esc,
})
providePortfolioSelection(selection, { esc, confirmClosed: () => actions.confirm.state.value === 'closed' })
// Issue #2538: while the panel is docked (split view, desktop) the page leaves room for it: the timeline narrows by the panel width.
const panelMode = usePortfolioPanelMode()
const panelW = usePortfolioPanelWidth()
const splitDocked = computed(() => panelMode.split.value && actions.turnPanel.state.open && panelW.width.value !== null)
// Resume counts come from the persisted fleet snapshot: read for the projects in scope (concurrency 4).
watch(projectIdsInScope, (ids) => { actions.fleet.loadSnapshots(ids) }, { immediate: true })

// The toast stack sits above the confirmation bar and the footer: their measured height is --pf-bottom-h.
const bottom = ref(null)
let ro = null
function measureBottom() {
  const root = bottom.value?.parentElement
  if (!root) return
  // the confirmation bar and the selection bar share one grid slot (the hidden one measures 0)
  const bars = root.querySelectorAll('.pf-confirm, .pf-selbar')
  let barH = 0
  for (const b of bars) barH += b.offsetHeight || 0
  root.style.setProperty('--pf-bottom-h', `${(bottom.value?.offsetHeight || 0) + barH}px`)
}
onMounted(() => {
  measureBottom()
  if (typeof ResizeObserver !== 'undefined' && bottom.value) {
    ro = new ResizeObserver(measureBottom)
    ro.observe(bottom.value)
    const selBar = bottom.value.parentElement?.querySelector('.pf-selbar')
    if (selBar) ro.observe(selBar)
  }
})
watch(() => [actions.confirm.state.value, selection.active], () => nextTick(measureBottom))
onBeforeUnmount(() => ro?.disconnect())

const counts = computed(() => ({
  total: scopeSessions.value.length,
  processing: scopeSessions.value.filter(isProcessing).length,
}))
// Status counts ignore the active filter and search; same nowMs as the row labels (5-day boundary).
const statusCounts = computed(() =>
  countStatuses(scopeSessions.value, { isUnread: (id) => sessionStore.isUnreviewed(id), nowMs: timeView.nowMs.value })
)

// Unknown or deleted project (D-E): fall back to All, rewrite the URL, show a dismissible notice.
const noticeVisible = ref(false)
watch(
  () => resolved.value.unknown,
  (unknown) => {
    if (!unknown) return
    noticeVisible.value = true
    router.replace({ path: '/portfolio' })
  },
  { immediate: true }
)

// Picking a valid scope clears the notice (an unknown one must not: both watchers fire in one flush).
watch(
  () => [route.query.project, resolved.value.unknown, resolved.value.pending],
  ([p, unknown, pending]) => { if (p && !unknown && !pending) noticeVisible.value = false }
)

const scopeName = computed(() => {
  if (resolved.value.scope === ALL_SCOPE) return 'all projects'
  return projectStore.portfolioProjects.get(resolved.value.scope)?.name || 'this project'
})

const showRows = computed(() => loaded.value && counts.value.total > 0)

const placeholderText = computed(() => {
  if (uiStore.appDataStatus === 'loading') return 'Loading projects…'
  if (uiStore.appDataStatus === 'failed') return 'Projects could not be loaded.'
  if (projectStore.portfolioProjects.size === 0) {
    return 'No projects yet. Use New project in the options menu to create one.'
  }
  return `No sessions in ${scopeName.value} yet.`
})
</script>

<style scoped>
.pf-view {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: auto auto auto 1fr auto auto;
  grid-template-columns: minmax(0, 1fr); /* a wide control row never widens the page */
  grid-template-areas:
    'pnotice'
    'control'
    'notice'
    'timeline'
    'selection'
    'footer';
  position: relative;
  overflow: hidden;
  background: var(--pf-bg);
  color: var(--pf-text);
}
/* issue #2538: split view; the panel itself is fixed over this reserved strip */
.pf-view.pf-split { padding-right: var(--pf-split-w); box-sizing: border-box; }

.pf-control-area { grid-area: control; }
/* Issue #2716: the "Project not found" notice (no row, no space, while hidden) */
.pf-notice {
  grid-area: pnotice;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 4px 2px 12px;
  border-bottom: 1px solid var(--pf-line);
  background: var(--pf-accent-soft);
  color: var(--pf-text);
  font-size: 13px;
}
.pf-notice-text { flex: 1; min-width: 0; }
.pf-notice-dismiss {
  min-width: 32px;
  min-height: 32px;
  border: 0;
  background: transparent;
  color: var(--pf-text);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  border-radius: 4px;
}
.pf-notice-dismiss:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: -2px; }
@media (pointer: coarse) { .pf-notice-dismiss { min-width: 44px; min-height: 44px; } }
.pf-notice-area { grid-area: notice; }
.pf-bottom { grid-area: footer; display: flex; flex-direction: column; }

.pf-timeline {
  grid-area: timeline;
  min-height: 0;
  overflow: hidden;
  background: var(--pf-bg);
}

.pf-timeline:has(.pf-placeholder) { padding: 16px 12px; }

.pf-placeholder {
  margin: 0;
  font-size: 14px;
  color: var(--pf-muted);
}
</style>
