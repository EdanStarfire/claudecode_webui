import { createRouter, createWebHashHistory } from 'vue-router'
import { useSettingsStore } from '../stores/settings'
import { useUIStore } from '../stores/ui'
import NoSessionSelected from '../components/session/NoSessionSelected.vue'
import SessionView from '../components/session/SessionView.vue'
import ProjectOverview from '../components/project/ProjectOverview.vue'
import PortfolioView from '../components/portfolio/PortfolioView.vue'
import AtAGlanceView from '../components/ataglance/AtAGlanceView.vue'
import FollowupHistoryView from '../components/followuphistory/FollowupHistoryView.vue'
import AuditView from '../components/audit/AuditView.vue'
import AnalyticsView from '../components/analytics/AnalyticsView.vue'
import SettingsLayout from '../components/settings/SettingsLayout.vue'
import ResourceStandaloneView from '../components/common/ResourceStandaloneView.vue'
import ResourceDiffStandaloneView from '../components/common/ResourceDiffStandaloneView.vue'

const routes = [
  {
    // Issue #2634 (At a Glance AG5): the app root is At a Glance (typed address, sign-in, installed app). `/at-a-glance` is an
    // alias of the same route (same name, no redirect, so no extra history entry and saved links keep working). It is a section of its
    // own (#2632): the stored Overview / Portfolio choice is untouched while on it.
    path: '/',
    alias: '/at-a-glance',
    name: 'at-a-glance',
    component: AtAGlanceView
  },
  {
    // The former root page: the Overview start page ("nothing selected"), now at its own address.
    path: '/overview',
    name: 'home',
    component: NoSessionSelected
  },
  {
    // Issue #2675: the Follow-ups page (Report / All, `?view=` and `?days=`), a section of its own like At a Glance.
    path: '/followups',
    name: 'followups',
    component: FollowupHistoryView
  },
  {
    path: '/audit',
    name: 'audit',
    component: AuditView
  },
  {
    path: '/analytics',
    name: 'analytics',
    component: AnalyticsView
  },
  {
    path: '/resource-view',
    name: 'resource-view',
    component: ResourceStandaloneView
  },
  {
    path: '/resource-diff',
    name: 'resource-diff',
    component: ResourceDiffStandaloneView
  },
  {
    path: '/project/:projectId',
    name: 'project',
    component: ProjectOverview,
    props: true
  },
  {
    // Issue #2428 (Portfolio P1). Scope via `?project=<id>`; the view reads route.query.project.
    path: '/portfolio',
    name: 'portfolio',
    component: PortfolioView
  },
  {
    path: '/session/:sessionId',
    name: 'session',
    component: SessionView,
    props: true
  },
  {
    path: '/session/:sessionId/archive/:archiveId',
    name: 'session-archive',
    component: SessionView,
    props: true
  },
  {
    path: '/archive/agent/:agentId/:archiveId',
    name: 'agent-archive',
    component: SessionView,
    props: route => ({
      sessionId: route.params.agentId,
      archiveId: route.params.archiveId,
      isDeletedAgent: true
    })
  },
  // ---- Settings routes (Phase 0: all mount placeholder SettingsLayout) ----
  {
    path: '/settings/session/:sessionId/:section?',
    name: 'settings-session',
    component: SettingsLayout,
    props: true
  },
  {
    path: '/settings/template/:templateId/:section?',
    name: 'settings-template',
    component: SettingsLayout,
    props: true
  },
  {
    path: '/settings/profile/:profileId/:section?',
    name: 'settings-profile',
    component: SettingsLayout,
    props: true
  },
  {
    path: '/settings/secret/:secretName/:section?',
    name: 'settings-secret',
    component: SettingsLayout,
    props: true
  },
  {
    path: '/settings/schedules',
    name: 'settings-schedules',
    component: SettingsLayout
  },
  {
    path: '/settings/schedule/:scheduleId/:section?',
    name: 'settings-schedule',
    component: SettingsLayout,
    props: true
  },
  {
    path: '/settings/templates',
    name: 'settings-templates',
    component: SettingsLayout
  },
  {
    path: '/settings/profiles',
    name: 'settings-profiles',
    component: SettingsLayout
  },
  {
    path: '/settings/secrets',
    name: 'settings-secrets',
    component: SettingsLayout
  },
  {
    path: '/settings/relays',
    name: 'settings-relays',
    component: SettingsLayout
  },
  {
    path: '/settings/features',
    name: 'settings-features',
    component: SettingsLayout
  },
  {
    path: '/settings/notifications',
    name: 'settings-notifications',
    component: SettingsLayout
  },
  {
    path: '/settings/read-aloud',
    name: 'settings-read-aloud',
    component: SettingsLayout
  },
  {
    path: '/settings/mcp-servers',
    name: 'settings-mcp-servers',
    component: SettingsLayout
  },
  {
    path: '/settings/hooks',
    name: 'settings-hooks',
    component: SettingsLayout
  },
  {
    path: '/settings/pricing',
    name: 'settings-pricing',
    component: SettingsLayout
  },
  {
    path: '/settings/providers',
    name: 'settings-providers',
    component: SettingsLayout
  },
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

router.beforeEach((to, from, next) => {
  // Issue #2428 (D-A): while Portfolio is the chosen view, every /project/<id> navigation (any
  // router.push, router-link, bookmark or typed hash) lands on /portfolio?project=<id>. Runs BEFORE
  // the dirty guard below on purpose: `replace: true` re-enters this guard with to=/portfolio, so the
  // dirty guard still evaluates the real destination, and the query-only skip is untouched. The
  // redirect only matches name === 'project', so it cannot loop.
  if (to.name === 'project' && useUIStore().viewMode === 'portfolio') {
    next({ path: '/portfolio', query: { project: to.params.projectId }, replace: true })
    return
  }
  // A query-only change on the same path (e.g. Library > Relays `?tab=`) does not leave the editing
  // area, so unsaved edits are not at risk and the guard stays out of the way.
  if (from.name && to.path === from.path) {
    next()
    return
  }
  // useSettingsStore() is safe to call outside setup() once Pinia is initialized
  const settingsStore = useSettingsStore()
  const blocked = settingsStore.requestNavigation(to)
  if (blocked) {
    next(false)
  } else {
    next()
  }
})

// Entering /portfolio by any means (switch, URL, redirect) makes Portfolio the chosen view, so the
// header switch never contradicts the page. After the navigation succeeded (a blocked one changes nothing).
router.afterEach((to) => {
  const ui = useUIStore()
  if (to.name === 'portfolio') ui.setViewMode('portfolio')
  // Issue #2632: remember where each side of the switch last was (scope included) for the way back from At a Glance.
  const first = (v) => (Array.isArray(v) ? v[0] : v)
  if (to.name === 'portfolio') {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(to.query)) {
      if (['panel', 'turn', 'run'].includes(k) || first(v) == null) continue
      q.set(k, String(first(v)))
    }
    const project = first(to.query.project)
    ui.setLastViewRoutes({
      portfolio: q.toString() ? `/portfolio?${q}` : '/portfolio',
      overview: project ? `/project/${encodeURIComponent(project)}` : '/overview',
    })
  } else if (to.name === 'project') {
    const id = to.params.projectId
    ui.setLastViewRoutes({ overview: `/project/${encodeURIComponent(id)}`, portfolio: `/portfolio?project=${encodeURIComponent(id)}` })
  } else if (to.name === 'home') {
    // The Overview start page has its own address and is the Overview side of the switch (like /portfolio is the other).
    ui.setViewMode('overview')
    ui.setLastViewRoutes({ overview: '/overview', portfolio: '/portfolio' })
  }
})

export default router
