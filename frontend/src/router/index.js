import { createRouter, createWebHashHistory } from 'vue-router'
import { useSettingsStore } from '../stores/settings'
import { useUIStore } from '../stores/ui'
import { resolveNotificationRun } from '../utils/notificationTarget'
import SessionView from '../components/session/SessionView.vue'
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
    // own (#2632).
    path: '/',
    alias: '/at-a-glance',
    name: 'at-a-glance',
    component: AtAGlanceView
  },
  {
    // Retired start page: old links and bookmarks land on the Portfolio.
    path: '/overview',
    redirect: '/portfolio'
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
    // Retired Project Overview: every /project/<id> address (extra query parameters dropped) opens that project in the Portfolio.
    path: '/project/:projectId',
    redirect: to => ({ path: '/portfolio', query: { project: to.params.projectId } })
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
    path: '/settings/summarizer',
    name: 'settings-summarizer',
    component: SettingsLayout
  },
  {
    path: '/settings/summarizer-comparison',
    name: 'settings-summarizer-comparison',
    component: SettingsLayout
  },
  {
    path: '/settings/reach-guide',
    name: 'settings-reach-guide',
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

// Issue #2709: a notification link names the run its turn belonged to; resolve it before the page opens.
router.beforeEach((to) => resolveNotificationRun(to).then((redirect) => redirect || undefined))

router.beforeEach((to, from, next) => {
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

// Remember the last Portfolio address (scope included) for the header Portfolio button.
router.afterEach((to) => {
  if (to.name !== 'portfolio') return
  const first = (v) => (Array.isArray(v) ? v[0] : v)
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(to.query)) {
    if (['panel', 'turn', 'run'].includes(k) || first(v) == null) continue
    q.set(k, String(first(v)))
  }
  useUIStore().setLastPortfolioRoute(q.toString() ? `/portfolio?${q}` : '/portfolio')
})

export default router
