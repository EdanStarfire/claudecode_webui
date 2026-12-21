<template>
  <div class="pf-view" data-testid="portfolio-view">
    <PortfolioScopeBar
      :scope="resolved.scope"
      :notice="noticeVisible"
      @dismiss-notice="noticeVisible = false"
    />
    <PortfolioControlBar v-if="showRows" class="pf-control-area" :counts="statusCounts" :grouping-label="viewOptions.groupingLabel.value" />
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
    <div class="pf-bottom">
      <PortfolioHistoryRebuild :rebuild="stints.historyRebuild" />
      <PortfolioFooter :total="counts.total" :processing="counts.processing" />
    </div>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { ALL_SCOPE, isProcessing, resolveScope, sessionsInScope } from '@/utils/portfolioScope'
import { countStatuses } from '@/utils/portfolioFilter'
import PortfolioScopeBar from './PortfolioScopeBar.vue'
import PortfolioFooter from './PortfolioFooter.vue'
import PortfolioRows from './PortfolioRows.vue'
import PortfolioControlBar from './PortfolioControlBar.vue'
import PortfolioStintsNotice from './PortfolioStintsNotice.vue'
import PortfolioHistoryRebuild from './PortfolioHistoryRebuild.vue'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { providePortfolioFilters } from '@/composables/usePortfolioFilters'
import { providePortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { providePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { providePortfolioTimeView } from '@/composables/usePortfolioTimeView'
import { usePortfolioHistoryRebuild } from '@/composables/usePortfolioHistoryRebuild'

// Issue #2428 (Portfolio P1): the page frame. Later stages fill the named grid areas:
//   scope / control (time controls, P5; P6 adds the left side) / notice / timeline / selection (P9) / footer.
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
// Issue #2439 (P6): status filter + search, instance state (cleared when the page unmounts, kept on scope change).
providePortfolioFilters()
// Issue #2440 (P7): grouping / sort / density (per browser) and the collapse state (per page instance: reset on leaving).
const viewOptions = providePortfolioViewOptions()
providePortfolioCollapse()

const loaded = computed(() => uiStore.appDataStatus === 'loaded')
const resolved = computed(() =>
  resolveScope(route.query.project, projectStore.projects, loaded.value)
)

// One assignment feeds the footer counts, the rows and the status counts (footer == rows == counts).
const scopeSessions = computed(() =>
  sessionsInScope(resolved.value.scope, projectStore.projects, sessionStore.sessions)
)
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
  return projectStore.projects.get(resolved.value.scope)?.name || 'this project'
})

const showRows = computed(() => loaded.value && counts.value.total > 0)

const placeholderText = computed(() => {
  if (uiStore.appDataStatus === 'loading') return 'Loading projects…'
  if (uiStore.appDataStatus === 'failed') return 'Projects could not be loaded.'
  if (projectStore.projects.size === 0) {
    return 'No projects yet. Create a project from the project bar to see it here.'
  }
  return `No sessions in ${scopeName.value} yet.`
})
</script>

<style scoped>
.pf-view {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: auto auto auto 1fr auto;
  grid-template-areas:
    'scope'
    'control'
    'notice'
    'timeline'
    'footer';
  overflow: hidden;
  background: var(--pf-bg);
  color: var(--pf-text);
}

.pf-control-area { grid-area: control; }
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
