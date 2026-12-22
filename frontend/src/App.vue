<template>
  <div class="app-shell" data-testid="app-root">
    <!-- Row 1: Dark app chrome bar -->
    <HeaderRow1 v-if="!isStandaloneViewerRoute" />

    <!-- Row 2+3: Legacy project pills + agent strip, or experimental breadcrumb nav header (#1723) -->
    <!-- The standalone viewer route (#1896) is only ever reached via window.open() in a fresh
         tab, never in-app navigation, so gating this whole block with v-if (rather than folding
         another `&& !isStandaloneViewerRoute` into each v-show below) is safe and avoids
         mounting the pill-bar/strip's store watchers for a tab that renders none of it. -->
    <template v-if="!isStandaloneViewerRoute">
      <template v-if="!uiStore.experimentalNavHeader">
        <ProjectPillBar v-show="!isSettingsRoute" />
        <AgentStrip v-show="!isSettingsRoute" />
      </template>
      <BreadcrumbNavHeader v-else v-show="!isSettingsRoute" />
    </template>

    <!-- Main Content (chat + right panel) -->
    <div class="main-layout">
      <!-- Center Panel (router view) -->
      <main class="center-panel">
        <router-view v-slot="{ Component }">
          <KeepAlive :include="cacheableViewNames" :max="200">
            <component :is="Component" :key="cacheKey" />
          </KeepAlive>
        </router-view>
      </main>

      <!-- Overlay backdrop for responsive right panel — inside .main-layout so it is anchored to the flex container -->
      <div
        id="right-panel-backdrop"
        :class="{ 'show': rightPanelVisible && isTabletOrMobile }"
        @click="uiStore.setRightPanelVisible(false)"
      ></div>

      <!-- Right Panel: On desktop, v-show controls in-flow visibility;
           on mobile/tablet, overlay CSS handles transform-based slide -->
      <RightSidebar
        v-if="!isStandaloneViewerRoute"
        v-show="!isFullWidthRoute && (rightPanelVisible || isTabletOrMobile)"
        :class="{ 'panel-overlay': isTabletOrMobile, 'panel-visible': rightPanelVisible }"
      />
    </div>

    <!-- Auth Prompt (issue #728) -->
    <AuthPrompt v-if="showAuthPrompt" @authenticated="onAuthenticated" />

    <!-- Watchdog alert banners (issue #1130) -->
    <AlertBanner />

    <!-- Honest empty-state banner for failed initial load / deep-link fetch (issue #1977) -->
    <LoadStatusBanner />

    <!-- Global Modals -->
    <FolderBrowserModal />
    <ProjectCreateModal />
    <ProjectEditModal />
    <SessionManageModal />
    <SessionInfoModal />
    <MinionViewModal />
    <DeletedAgentsModal />
    <RestartModal />
    <MermaidFullView />
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, watch, provide, ref } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useViewedReporting } from './composables/useViewedReporting'
import HeaderRow1 from './components/layout/HeaderRow1.vue'
import ProjectPillBar from './components/layout/ProjectPillBar.vue'
import AgentStrip from './components/layout/AgentStrip.vue'
import BreadcrumbNavHeader from './components/layout/BreadcrumbNavHeader.vue'
import RightSidebar from './components/layout/RightSidebar.vue'
import FolderBrowserModal from './components/common/FolderBrowserModal.vue'
import ProjectCreateModal from './components/project/ProjectCreateModal.vue'
import ProjectEditModal from './components/project/ProjectEditModal.vue'
import SessionManageModal from './components/session/SessionManageModal.vue'
import SessionInfoModal from './components/session/SessionInfoModal.vue'
import MinionViewModal from './components/legion/MinionViewModal.vue'
import DeletedAgentsModal from './components/layout/DeletedAgentsModal.vue'
import RestartModal from './components/layout/RestartModal.vue'
import AuthPrompt from './components/common/AuthPrompt.vue'
import MermaidFullView from './components/common/MermaidFullView.vue'
import AlertBanner from './components/common/AlertBanner.vue'
import LoadStatusBanner from './components/common/LoadStatusBanner.vue'
import { useUIStore } from './stores/ui'
import { usePollingStore } from './stores/polling'
import { useSessionStore } from './stores/session'
import { useProjectStore } from './stores/project'
import { useTaskStore } from './stores/task'
import { useBackgroundTasksStore } from './stores/backgroundTasks'
import { apiGet, getAuthToken, setAuthToken, authRequired } from './utils/api'

const uiStore = useUIStore()
const showAuthPrompt = ref(false)
const wsStore = usePollingStore()
const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const taskStore = useTaskStore()
const backgroundTasksStore = useBackgroundTasksStore()
const router = useRouter()
const route = useRoute()
useViewedReporting() // Issue #2472

// Provide function for adding resource to attachments
const pendingResourceAttachment = ref(null)

function addAttachmentFromResource(resource) {
  pendingResourceAttachment.value = resource
}

provide('addAttachmentFromResource', addAttachmentFromResource)
provide('pendingResourceAttachment', pendingResourceAttachment)

// Computed properties from UI store
const rightPanelVisible = computed(() => uiStore.rightPanelVisible)
const isTabletOrMobile = computed(() => uiStore.windowWidth < 768)

// Full-width routes suppress the right sidebar (#1154)
const isFullWidthRoute = computed(() =>
  ['analytics', 'audit', 'portfolio'].includes(route.name) || route.path.startsWith('/settings/')
)

// Settings routes suppress the project pill bar and agent strip
const isSettingsRoute = computed(() => route.path.startsWith('/settings/'))

// Standalone resource viewer (issue #1896) — chrome-free popped-out tab, no app shell
const isStandaloneViewerRoute = computed(() => route.name === 'resource-view')

// KeepAlive config: only SessionView benefits from DOM preservation.
// All other views (ProjectOverview, NoSessionSelected, analytics, settings) pass through uncached.
const cacheableViewNames = ['SessionView']

// Cache key: one entry per route path, bumped on session reset so the stale tree is evicted.
const cacheKey = computed(() => {
  const path = route.path
  const sid = route.params.sessionId || route.params.agentId
  if (!sid) return path
  const reset = sessionStore.sessionResets.get(sid) || 0
  return `${path}::r${reset}`
})

// Clear project/session selection when navigating to analytics or audit (#1155, #1158)
watch(() => route.name, (routeName) => {
  if (routeName === 'analytics' || routeName === 'audit') {
    projectStore.clearProjectSelection()
    sessionStore.clearSessionSelection()
  }
})

// Auto-show right panel when tasks first appear (suppressed during session switch, #521)
watch(() => taskStore.currentHasTasks, (hasTasks, hadTasks) => {
  if (hasTasks && !hadTasks && !uiStore.suppressAutoShow) {
    uiStore.setPanelExpanded('tasks', true)
    uiStore.setRightPanelVisible(true)
  }
})

// Issue #2145: also auto-show when background tasks first appear (0 -> >0)
watch(() => backgroundTasksStore.currentCount, (count, prev) => {
  if (count > 0 && !prev && !uiStore.suppressAutoShow) {
    uiStore.setPanelExpanded('tasks', true)
    uiStore.setRightPanelVisible(true)
  }
})

// Issue #2040: re-show the auth prompt if any call site detects a 401 after the
// initial mount's one-shot check already passed. { immediate: true } covers the
// theoretical edge case of authRequired flipping true before this watcher attaches;
// in practice nothing calls the API before the initial auth check resolves.
watch(authRequired, (required) => {
  if (required) {
    showAuthPrompt.value = true
  }
}, { immediate: true })

// Initialize app on mount
onMounted(async () => {
  uiStore.initTheme()

  // Issue #728: Capture token from URL query param
  const urlParams = new URLSearchParams(window.location.search)
  const urlToken = urlParams.get('token')
  if (urlToken) {
    setAuthToken(urlToken)
    // Strip token from URL for security
    urlParams.delete('token')
    const cleanUrl = urlParams.toString()
      ? `${window.location.pathname}?${urlParams.toString()}${window.location.hash}`
      : `${window.location.pathname}${window.location.hash}`
    window.history.replaceState({}, '', cleanUrl)
  }

  // Issue #728: Check auth status before connecting
  try {
    const authStatus = await apiGet('/api/auth/check')
    if (authStatus.auth_required && !authStatus.authenticated) {
      showAuthPrompt.value = true
      return  // Don't initialize app until authenticated
    }
  } catch {
    // If auth check fails, try to proceed (server may be down)
  }

  // Issue #1896: the standalone resource viewer is a single-document reader tab —
  // it needs none of projects/sessions/poll-cursor/UI-polling, so skip the fetch fleet.
  if (isStandaloneViewerRoute.value) {
    return
  }

  initializeApp()
})

async function onAuthenticated() {
  window.location.reload()
}

async function initializeApp() {
  wsStore.setupVisibilityHandler()

  // Fetch cursor alongside initial data so polling starts from current head,
  // preventing historical events from replaying and corrupting session_ids (#870).
  // Issue #1977: project/session loading now goes through wsStore.loadAppData(), which
  // tracks appDataStatus ('loading'/'loaded'/'failed') and never throws — it also gets
  // retried automatically on the poll loop's own reconnect if it failed here.
  const [, cursorResult] = await Promise.allSettled([
    wsStore.loadAppData(),
    apiGet('/api/poll/cursor'),
    // Issue #1998: one-time capability fetch — the manage modal's export panel and the
    // Isolation section's recording toggle need this before a user could open either.
    uiStore.fetchCapabilities()
  ])

  const cursor = cursorResult.status === 'fulfilled' ? (cursorResult.value?.cursor ?? 0) : 0
  if (cursorResult.status === 'rejected') {
    console.warn('[App] Failed to fetch poll cursor, falling back to 0')
  }

  // Start polling after initial data is loaded, from current cursor (skips history)
  wsStore.startUIPolling(cursor)

  // Handle window resize
  window.addEventListener('resize', uiStore.handleResize)
}

onUnmounted(() => {
  window.removeEventListener('resize', uiStore.handleResize)
  wsStore.stopUIPolling()
})
</script>

<style>
.app-shell {
  width: 100vw;
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.main-layout {
  flex: 1;
  display: flex;
  min-height: 0;
  overflow: hidden;
  position: relative;
}

.center-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  background: var(--bs-body-bg);
}

/* Overlay backdrop for responsive right panel — anchored to .main-layout (position: relative) */
#right-panel-backdrop {
  display: none;
  position: absolute;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.4);
  z-index: 1040;
  transition: opacity 0.2s;
}

#right-panel-backdrop.show {
  display: block;
}

/* Right panel overlay mode (tablet and mobile)
   Uses #right-sidebar ID to override scoped styles (position: relative) */
@media (max-width: 767px) {
  #right-sidebar.panel-overlay {
    position: absolute;
    right: 0;
    top: 0;
    bottom: 0;
    width: min(380px, 90vw);
    z-index: 1050;
    transform: translateX(100%);
    transition: transform 0.25s ease;
    box-shadow: -4px 0 16px rgba(0, 0, 0, 0.1);
  }

  #right-sidebar.panel-overlay.panel-visible {
    transform: translateX(0);
  }
}
</style>
