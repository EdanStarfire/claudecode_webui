<template>
  <div
    class="modal fade"
    id="manageSessionModal"
    tabindex="-1"
    aria-labelledby="manageSessionModalLabel"
    aria-hidden="true"
    ref="modalElement"
  >
    <div class="modal-dialog modal-dialog-centered">
      <div class="modal-content">
        <div class="modal-header">
          <h5 class="modal-title" id="manageSessionModalLabel">
            {{ confirmationView ? confirmationTitle : 'Manage Session' }}
          </h5>
          <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
        </div>
        <div class="modal-body">
          <!-- Loading State -->
          <div v-if="isPerformingAction" class="text-center py-4">
            <div class="spinner-border text-primary mb-3" role="status">
              <span class="visually-hidden">Loading...</span>
            </div>
            <p class="text-muted">{{ loadingMessage }}</p>
          </div>

          <!-- Confirmation Views -->
          <div v-else-if="confirmationView === 'reparent'">
            <div v-if="isLoadingReparentTargets" class="text-center py-3">
              <div class="spinner-border spinner-border-sm text-primary" role="status">
                <span class="visually-hidden">Loading hierarchy...</span>
              </div>
              <span class="ms-2 text-muted small">Loading hierarchy...</span>
            </div>
            <div v-else-if="reparentError" class="alert alert-danger">
              <strong>Error:</strong> {{ reparentError }}
            </div>
            <div v-else>
              <p class="text-muted small mb-2">Select a new parent for <strong>{{ session?.name }}</strong>. A parent may live in another project; deleting it never deletes children of another project.</p>
              <div class="reparent-target-list" role="listbox" aria-label="New parent" data-testid="parent-picker">
                <div
                  class="reparent-target-item"
                  role="option"
                  tabindex="0"
                  :aria-selected="selectedReparentTargetId === null"
                  :class="{ selected: selectedReparentTargetId === null }"
                  data-testid="parent-option-none"
                  @click="selectedReparentTargetId = null"
                  @keydown.enter.prevent="selectedReparentTargetId = null"
                  @keydown.space.prevent="selectedReparentTargetId = null"
                >
                  <span class="target-type-icon">⬆</span>
                  <span class="fw-semibold">No parent (top level)</span>
                </div>
                <template v-for="group in reparentGroups" :key="group.projectId">
                  <div class="reparent-project-head" :data-testid="`parent-project-${group.projectId}`">
                    {{ group.projectName }}<span v-if="group.own" class="text-muted"> (this project)</span>
                  </div>
                  <div
                    v-for="target in group.items"
                    :key="target.id"
                    class="reparent-target-item"
                    role="option"
                    :tabindex="target.disabled ? -1 : 0"
                    :aria-selected="selectedReparentTargetId === target.id"
                    :aria-disabled="target.disabled"
                    :class="{ selected: selectedReparentTargetId === target.id, disabled: target.disabled }"
                    :style="{ paddingLeft: `${target.depth * 16 + 8}px` }"
                    :data-testid="`parent-option-${target.id}`"
                    :title="target.reason || ''"
                    @click="!target.disabled && (selectedReparentTargetId = target.id)"
                    @keydown.enter.prevent="!target.disabled && (selectedReparentTargetId = target.id)"
                    @keydown.space.prevent="!target.disabled && (selectedReparentTargetId = target.id)"
                  >
                    <span class="target-type-icon">•</span>
                    <span>{{ target.name }}</span>
                    <span v-if="target.current" class="text-muted small"> (current parent)</span>
                    <span v-if="target.reason" class="text-muted small d-block">{{ target.reason }}</span>
                  </div>
                </template>
              </div>
            </div>
          </div>

          <div v-else-if="confirmationView === 'reset'">
            <div class="alert alert-danger mb-3">
              <strong>⚠️ Warning: This action cannot be undone</strong>
            </div>
            <p class="text-muted">This will clear the current conversation and restart the session with a fresh context.</p>
            <p class="text-muted">Session settings and configuration will be preserved.</p>
            <p v-if="archivingOff" class="text-danger" data-testid="no-archive-notice">
              Archiving is turned off for this session: no archive will be kept, so the current conversation cannot be reviewed or restored afterwards.
            </p>
          </div>

          <div v-else-if="confirmationView === 'erase-history'">
            <div class="alert alert-warning mb-3">
              <strong>Forget all past conversations?</strong>
            </div>
            <p class="text-muted">This will delete all distilled conversation history for this session. The agent will no longer have access to past context.</p>
          </div>

          <div v-else-if="confirmationView === 'erase-archives'">
            <div class="alert alert-danger mb-3">
              <strong>Clear playback records?</strong>
            </div>
            <p class="text-muted">This will delete all full playback records for this session. This cannot be undone.</p>
          </div>

          <div v-else-if="confirmationView === 'delete'">
            <div class="alert alert-danger mb-3">
              <strong>⚠️ Warning: This action cannot be undone</strong>
            </div>
            <p class="text-muted">This will permanently delete session <strong>{{ session?.name }}</strong><template v-if="!archivingOff"> and all archive data</template>.</p>
            <p v-if="archivingOff" class="text-danger" data-testid="no-archive-notice">
              Archiving is turned off for this session: no archive will be kept, so its conversation and artifacts cannot be reviewed or restored afterwards.
            </p>
            <p v-if="descendants.length > 0 && !isLoadingDescendants" class="text-muted small">
              Each child session is archived according to its own archive setting.
            </p>

            <!-- Cascading deletion warning for sessions with children -->
            <div v-if="isLoadingDescendants" class="text-center py-2">
              <div class="spinner-border spinner-border-sm text-secondary" role="status">
                <span class="visually-hidden">Checking for child sessions...</span>
              </div>
              <span class="ms-2 text-muted small">Checking for child sessions...</span>
            </div>
            <div v-if="!isLoadingDescendants && crossChildren.length > 0" class="alert alert-info mt-3" data-testid="cross-project-children">
              <strong>Sessions in other projects keep running.</strong> Their parent is deleted, so they become top-level sessions:
              <ul class="mb-0 mt-2">
                <li v-for="child in crossChildren" :key="child.session_id" class="small">
                  <strong>{{ child.name || child.session_id }}</strong>
                  <span class="text-muted"> ({{ projectName(child.project_id) }})</span>
                </li>
              </ul>
            </div>
            <div v-if="!isLoadingDescendants && descendants.length > 0" class="alert alert-warning mt-3">
              <strong>Cascading Deletion:</strong> This session has <strong>{{ descendants.length }}</strong> child session{{ descendants.length === 1 ? '' : 's' }} that will also be deleted:
              <ul class="mb-0 mt-2">
                <li v-for="child in descendants" :key="child.session_id" class="small">
                  <strong>{{ child.name || child.session_id }}</strong>
                  <span v-if="child.role" class="text-muted"> ({{ child.role }})</span>
                </li>
              </ul>
            </div>
          </div>

          <!-- Main Action List -->
          <div v-else>
            <!-- Error Message Display -->
            <div v-if="errorMessage" class="alert alert-danger alert-dismissible fade show" role="alert">
              <strong>Error:</strong> {{ errorMessage }}
              <button type="button" class="btn-close" @click="errorMessage = ''"></button>
            </div>

            <!-- Issue #2584: a TERMINATING session is transient; after the threshold it is "stuck" and can be force-stopped -->
            <div v-if="liveState === 'terminating'" class="alert mb-3" :class="stuckStopping ? 'alert-warning' : 'alert-secondary'" role="status" data-testid="stopping-notice">
              <strong>{{ stuckStopping ? 'Stuck stopping' : 'Stopping…' }}</strong>
              <div class="small" v-if="stuckStopping">This session has been stopping for over {{ STUCK_STOPPING_MS / 1000 }} s. Force stop finishes the termination; Restart also recovers it.</div>
            </div>

            <p class="text-muted">Choose how to manage this session:</p>

            <div class="d-grid gap-2">
              <!-- Non-destructive actions -->
              <button
                class="btn btn-outline-primary text-start"
                @click="handleRestart"
                :disabled="isPerformingAction"
              >
                <strong>🔄 Restart Agent</strong>
                <div class="small text-muted">Disconnect and resume session (keeps conversation)</div>
              </button>

              <button
                v-if="stuckStopping"
                class="btn btn-outline-danger text-start"
                data-testid="force-stop"
                @click="handleEndSession(true)"
                :disabled="isPerformingAction"
              >
                <strong>⛔ Force stop</strong>
                <div class="small text-muted">Finish the stuck termination and return the session to Stopped</div>
              </button>

              <button
                class="btn btn-outline-secondary text-start"
                @click="handleEndSession()"
                :disabled="isPerformingAction"
              >
                <strong>🚪 End Session</strong>
                <div class="small text-muted">Close agent and return to session list</div>
              </button>

              <button
                v-if="session?.project_id"
                class="btn btn-outline-secondary text-start"
                @click="showReparentView"
                :disabled="isPerformingAction"
              >
                <strong>Move to new parent…</strong>
                <div class="small text-muted">Reassign this minion within the hierarchy</div>
              </button>

              <button
                v-if="canMarkUnread"
                class="btn btn-outline-secondary text-start"
                @click="handleMarkUnread"
                :disabled="isPerformingAction || session?.is_processing"
              >
                <strong><i class="bi bi-envelope-exclamation me-1"></i> Mark Unread</strong>
                <div class="small text-muted">Restore the orange unread indicator</div>
              </button>

              <button
                class="btn btn-outline-secondary text-start"
                @click="handleNewSessionFromConfig"
                :disabled="isPerformingAction"
              >
                <strong><i class="bi bi-magic me-1"></i> New Session From This Configuration</strong>
                <div class="small text-muted">Create a new, empty session linked to the same template and settings</div>
              </button>

              <!-- Visual separator -->
              <hr class="my-2">

              <!-- Danger Zone -->
              <div class="danger-zone-header">
                <h6 class="text-danger mb-2">Danger Zone</h6>
              </div>

              <!-- Destructive actions -->
              <button
                class="btn btn-outline-warning text-start"
                @click="showResetConfirmation"
                :disabled="isPerformingAction"
              >
                <strong>Reset Session</strong>
                <div class="small text-muted">Clear conversation and restart session</div>
              </button>

              <button
                class="btn btn-outline-danger text-start"
                @click="showDeleteConfirmation"
                :disabled="isPerformingAction"
              >
                <strong>Delete Session</strong>
                <div class="small text-muted">Permanently delete session and archive data</div>
              </button>

              <!-- Knowledge Management (conditional) -->
              <template v-if="historyArchivesStatus.has_history || historyArchivesStatus.has_archives">
                <hr class="my-2">

                <div class="knowledge-section-header">
                  <h6 class="text-secondary mb-2">Knowledge Management</h6>
                </div>

                <button
                  v-if="historyArchivesStatus.has_history"
                  class="btn btn-outline-secondary text-start"
                  @click="confirmationView = 'erase-history'"
                  :disabled="isPerformingAction"
                >
                  <strong>Delete History</strong>
                  <div class="small text-muted">Forget all past conversations</div>
                </button>

                <button
                  v-if="historyArchivesStatus.has_archives"
                  class="btn btn-outline-secondary text-start"
                  @click="confirmationView = 'erase-archives'"
                  :disabled="isPerformingAction"
                >
                  <strong>Delete Archives</strong>
                  <div class="small text-muted">Clear full playback records for session</div>
                </button>
              </template>

              <!-- Fixture Recording (issue #1998, conditional on --enable-session-recording) -->
              <template v-if="uiStore.sessionRecordingAvailable">
                <hr class="my-2">

                <div class="knowledge-section-header">
                  <h6 class="text-secondary mb-2">Fixture Recording</h6>
                </div>

                <div class="d-flex gap-2 mb-2">
                  <input
                    type="text"
                    class="form-control form-control-sm"
                    v-model="exportName"
                    placeholder="Fixture name (default: session ID)"
                    :disabled="isExporting"
                  >
                  <button
                    class="btn btn-outline-secondary text-nowrap"
                    @click="handleExportFixture"
                    :disabled="isPerformingAction || isExporting"
                  >
                    {{ isExporting ? 'Exporting…' : 'Export Fixture' }}
                  </button>
                </div>

                <div v-if="exportResult?.success" class="alert alert-success small mb-2">
                  <strong>Export succeeded.</strong> Fixture written to
                  <code>{{ exportResult.fixture_dir }}</code>.
                  <ul class="mb-0 mt-2 ps-3">
                    <li v-for="(present, marker) in exportResult.markers" :key="marker">
                      {{ present ? '✔' : '✘' }} {{ marker }}
                    </li>
                  </ul>
                </div>

                <div v-else-if="exportResult && exportResult.success === false" class="alert alert-warning small mb-2">
                  <strong>Export failed.</strong>
                  {{ exportResult.missing_markers?.length }} required scenario marker{{ exportResult.missing_markers?.length === 1 ? '' : 's' }} missing:
                  <ul class="mb-0 mt-2 ps-3">
                    <li v-for="marker in exportResult.missing_markers" :key="marker">✘ {{ marker }}</li>
                  </ul>
                </div>
              </template>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <!-- Confirmation View Buttons -->
          <template v-if="confirmationView && !isPerformingAction">
            <button type="button" class="btn btn-secondary" @click="cancelConfirmation">Cancel</button>
            <button
              v-if="confirmationView === 'reparent'"
              type="button"
              class="btn btn-primary"
              :disabled="selectedReparentTargetId === undefined || isLoadingReparentTargets"
              @click="executeReparent"
            >
              Confirm Move
            </button>
            <button
              v-else
              type="button"
              class="btn"
              :class="confirmationView === 'delete' ? 'btn-danger' : 'btn-warning'"
              @click="executeConfirmation"
            >
              {{ confirmationView === 'delete' ? 'Delete Session'
                 : confirmationView === 'erase-history' ? 'Delete History'
                 : confirmationView === 'erase-archives' ? 'Delete Archives'
                 : 'Confirm Reset' }}
            </button>
          </template>
          <!-- Default Button -->
          <button v-else-if="!isPerformingAction" type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { STUCK_STOPPING_MS, isStuckStopping } from '@/utils/sessionRules'
import { useRouter } from 'vue-router'
import { useSessionStore, buildSeedSessionRoute } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { useMessageStore } from '@/stores/message'
import { useLegionStore } from '@/stores/legion'
import { api } from '@/utils/api'
import { goToStartPage } from '@/utils/startPage'
import { useProjectStore } from '@/stores/project'
import { buildParentTargets } from '@/utils/parentTargets'

const router = useRouter()
const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const uiStore = useUIStore()
const wsStore = usePollingStore()
const messageStore = useMessageStore()
const legionStore = useLegionStore()

// State
const session = ref(null)
// Issue #2471: opened from the Portfolio (explicit option set by its menu action, else the route at
// open time) -> actions must not navigate away from it. `notify` is the Portfolio's toast sink.
const openedFromPortfolio = ref(false)
let portfolioNotify = null
const isPerformingAction = ref(false)
const loadingMessage = ref('')
const errorMessage = ref('')
const confirmationView = ref(null) // 'reset', 'delete', 'erase-history', 'erase-archives', 'reparent', or null
const modalElement = ref(null)
let modalInstance = null

// Descendant tracking for cascading deletion warning
const descendants = ref([])
const crossChildren = ref([])
const projectName = (id) => projectStore.projects.get(id)?.name || 'another project'
const isLoadingDescendants = ref(false)

// Fixture export (issue #1998)
const exportName = ref('')
const isExporting = ref(false)
const exportResult = ref(null)

// History/archives status
const historyArchivesStatus = ref({ has_history: false, has_archives: false })
const isLoadingStatus = ref(false)

// Reparent state
const reparentGroups = ref([])
const isLoadingReparentTargets = ref(false)
const reparentError = ref('')
const selectedReparentTargetId = ref(undefined)

// Issue #2584: live state (the modal's `session` is a snapshot) + a clock so "Stuck stopping" appears while open
const liveSession = computed(() => sessionStore.getSession(session.value?.session_id) ?? session.value)
const liveState = computed(() => String(liveSession.value?.state ?? '').toLowerCase())
const nowMs = ref(Date.now())
let clockTimer = null
const stuckStopping = computed(() => isStuckStopping(liveSession.value, nowMs.value))

// Computed
const canMarkUnread = computed(() =>
  sessionStore.hasFinishedTurn(session.value?.session_id) &&
  !sessionStore.isUnreviewed(session.value?.session_id)
)

const confirmationTitle = computed(() => {
  if (confirmationView.value === 'reset') return 'Reset Session'
  if (confirmationView.value === 'delete') return 'Delete Session'
  if (confirmationView.value === 'erase-history') return 'Delete History'
  if (confirmationView.value === 'erase-archives') return 'Delete Archives'
  if (confirmationView.value === 'reparent') return 'Move to New Parent'
  return 'Manage Session'
})

// Issue #2512: archive_on_reset_delete (effective value; default on), shared with the Portfolio batch
// confirmation (#2540) through sessionStore.archiveOnResetDelete.
const archivingOff = computed(() => {
  const id = session.value?.session_id
  if (!id) return false
  const stored = sessionStore.archiveOnResetDelete(id)
  if (stored !== null) return stored === false
  return session.value?.config?.archive_on_reset_delete === false
})

// Show reset confirmation
function showResetConfirmation() {
  confirmationView.value = 'reset'
  if (session.value?.session_id) sessionStore.fetchSessionDetails(session.value.session_id)
}

// Show delete confirmation with descendant check
async function showDeleteConfirmation() {
  confirmationView.value = 'delete'
  descendants.value = []
  crossChildren.value = []
  if (session.value?.session_id) sessionStore.fetchSessionDetails(session.value.session_id)

  if (!session.value) return

  // Fetch descendants to show cascading deletion warning
  isLoadingDescendants.value = true
  try {
    const response = await api.get(`/api/sessions/${session.value.session_id}/descendants`)
    descendants.value = response.descendants || []
    crossChildren.value = response.cross_project_children || []
  } catch (error) {
    console.error('Failed to fetch descendants:', error)
    // Continue without descendants - not critical for deletion
    descendants.value = []
    crossChildren.value = []
  } finally {
    isLoadingDescendants.value = false
  }
}

// Show the parent picker (issue #2746: every project, the session's own first)
function showReparentView() {
  confirmationView.value = 'reparent'
  reparentError.value = ''
  selectedReparentTargetId.value = undefined
  if (!session.value) return
  reparentGroups.value = buildParentTargets({
    subject: session.value,
    sessions: Array.from(sessionStore.sessions.values()),
    projects: projectStore.orderedProjects,
  }).groups
}

// Execute the reparent operation
async function executeReparent() {
  if (selectedReparentTargetId.value === undefined) return
  if (!session.value?.project_id) return

  isPerformingAction.value = true
  loadingMessage.value = 'Moving minion...'
  try {
    await legionStore.reparentMinion(
      session.value.project_id,
      session.value.session_id,
      selectedReparentTargetId.value  // null = root
    )
    if (modalInstance) modalInstance.hide()
  } catch (err) {
    reparentError.value = err.data?.detail || err.message || 'Failed to reparent minion'
    confirmationView.value = 'reparent'
  } finally {
    isPerformingAction.value = false
  }
}

// Cancel confirmation and return to main view
function cancelConfirmation() {
  confirmationView.value = null
}

// Mark session as unread (issue #1597)
async function handleMarkUnread() {
  if (!session.value) return
  const sessionId = session.value.session_id
  const projectId = session.value.project_id
  const wasCurrent = sessionStore.currentSessionId === sessionId
  isPerformingAction.value = true
  loadingMessage.value = 'Marking unread...'
  try {
    await sessionStore.markUnread(sessionId)
    if (modalInstance) modalInstance.hide()
    if (wasCurrent && projectId && !openedFromPortfolio.value) router.push({ path: '/portfolio', query: { project: projectId } })
  } catch (error) {
    errorMessage.value = `Failed to mark unread: ${error.data?.detail || error.message || 'Unknown error'}`
  } finally {
    isPerformingAction.value = false
  }
}

// New session seeded from this session's configuration (issue #2164)
async function handleNewSessionFromConfig() {
  if (!session.value) return

  isPerformingAction.value = true
  loadingMessage.value = 'Preparing new session...'
  try {
    await sessionStore.fetchSessionDetails(session.value.session_id)
    const target = buildSeedSessionRoute(session.value)
    if (modalInstance) modalInstance.hide()
    router.push(target)
  } catch (error) {
    console.error('Error preparing seeded session:', error)
    const errorMsg = error.data?.detail || error.message || 'Unknown error'
    errorMessage.value = `Error preparing new session: ${errorMsg}`
  } finally {
    isPerformingAction.value = false
  }
}

// Execute the pending confirmation action
async function executeConfirmation() {
  if (confirmationView.value === 'reset') {
    await confirmResetSession()
  } else if (confirmationView.value === 'delete') {
    await confirmDeleteSession()
  } else if (confirmationView.value === 'erase-history') {
    await confirmEraseHistory()
  } else if (confirmationView.value === 'erase-archives') {
    await confirmEraseArchives()
  }
}

// Handle restart (calls /restart endpoint)
async function handleRestart() {
  if (!session.value) return

  isPerformingAction.value = true
  loadingMessage.value = 'Restarting session...'

  try {
    const response = await sessionStore.restartSession(session.value.session_id)

    if (response.success) {
      console.log('Session restarted successfully')

      // Close modal
      if (modalInstance) {
        modalInstance.hide()
      }
    } else {
      const errorMsg = response.error || response.detail || 'Failed to restart session'
      console.error('Failed to restart session:', errorMsg)
      errorMessage.value = `Failed to restart session: ${errorMsg}`
    }
  } catch (error) {
    console.error('Error restarting session:', error)
    const errorMsg = error.data?.detail || error.message || 'Unknown error'
    errorMessage.value = `Error restarting session: ${errorMsg}`
  } finally {
    isPerformingAction.value = false
  }
}

// Handle end session (terminates and navigates away, except when opened from the Portfolio)
async function handleEndSession(force = false) {
  if (!session.value) return

  const fromPortfolio = openedFromPortfolio.value
  const notify = portfolioNotify
  const name = session.value.name || session.value.session_id

  try {
    // Close modal first
    if (modalInstance) {
      modalInstance.hide()
    }

    console.log('Ending session', session.value.session_id)

    const sessionId = session.value.session_id

    // Call terminate endpoint
    await api.post(`/api/sessions/${sessionId}/terminate`)

    if (fromPortfolio) {
      // Issue #2471: stay on the Portfolio; the row updates through the live session update
      if (notify) notify({ kind: 'success', text: `${force === true ? 'Force stopped' : 'Ended'} ${name}` })
      return
    }

    // Only disconnect WebSocket if ending the currently selected session
    if (sessionStore.currentSessionId === sessionId) {
      await wsStore.disconnectSession()
      sessionStore.currentSessionId = null
      // Navigate to the start page only if we ended the currently selected session
      goToStartPage(router)
    }
    // If ending a different session, stay on current route
  } catch (error) {
    console.error('Error ending session:', error)
    if (fromPortfolio) {
      if (notify) {
        notify({ kind: 'danger', text: `Could not end ${name}: ${error?.data?.detail || error?.message || 'Unknown error'}` })
      }
      return
    }
    // Still navigate away even if terminate fails
    // Only disconnect WebSocket if ending the currently selected session
    if (sessionStore.currentSessionId === session.value?.session_id) {
      await wsStore.disconnectSession()
      sessionStore.currentSessionId = null
      // Navigate to the start page only if we ended the currently selected session
      goToStartPage(router)
    }
    // If ending a different session, stay on current route
  }
}

// Confirm reset session
async function confirmResetSession() {
  if (!session.value) return

  isPerformingAction.value = true
  loadingMessage.value = 'Resetting session...'

  try {
    const response = await sessionStore.resetSession(session.value.session_id)

    if (response.success) {
      console.log('Session reset successfully')

      // Close modal
      if (modalInstance) {
        modalInstance.hide()
      }
    } else {
      const errorMsg = response.error || response.detail || 'Failed to reset session'
      console.error('Failed to reset session:', errorMsg)
      errorMessage.value = `Failed to reset session: ${errorMsg}`
      confirmationView.value = null
    }
  } catch (error) {
    console.error('Error resetting session:', error)
    const errorMsg = error.data?.detail || error.message || 'Unknown error'
    errorMessage.value = `Error resetting session: ${errorMsg}`
    confirmationView.value = null
  } finally {
    isPerformingAction.value = false
  }
}

// Confirm delete session
async function confirmDeleteSession() {
  if (!session.value) return

  isPerformingAction.value = true
  loadingMessage.value = 'Deleting session...'

  try {
    const sessionIdToDelete = session.value.session_id

    // Delete session via store
    await sessionStore.deleteSession(sessionIdToDelete)

    // Navigate away if we're on the deleted session's page
    if (router.currentRoute.value.params.sessionId === sessionIdToDelete) {
      goToStartPage(router)
    }

    // Close modal
    if (modalInstance) {
      modalInstance.hide()
    }
  } catch (error) {
    console.error('Error deleting session:', error)
    const errorMsg = error.data?.detail || error.message || 'Unknown error'
    errorMessage.value = `Error deleting session: ${errorMsg}`
    confirmationView.value = null
  } finally {
    isPerformingAction.value = false
  }
}

// Confirm erase history
async function confirmEraseHistory() {
  if (!session.value) return

  isPerformingAction.value = true
  loadingMessage.value = 'Erasing history...'

  try {
    await sessionStore.eraseHistory(session.value.session_id)
    historyArchivesStatus.value.has_history = false
    confirmationView.value = null
  } catch (error) {
    console.error('Error erasing history:', error)
    errorMessage.value = `Error erasing history: ${error.message || 'Unknown error'}`
    confirmationView.value = null
  } finally {
    isPerformingAction.value = false
  }
}

// Confirm erase archives
async function confirmEraseArchives() {
  if (!session.value) return

  isPerformingAction.value = true
  loadingMessage.value = 'Erasing archives...'

  try {
    await sessionStore.eraseArchives(session.value.session_id)
    historyArchivesStatus.value.has_archives = false
    confirmationView.value = null
  } catch (error) {
    console.error('Error erasing archives:', error)
    errorMessage.value = `Error erasing archives: ${error.message || 'Unknown error'}`
    confirmationView.value = null
  } finally {
    isPerformingAction.value = false
  }
}

// Export fixture (issue #1998)
async function handleExportFixture() {
  if (!session.value) return

  isExporting.value = true
  exportResult.value = null
  try {
    const name = exportName.value.trim() || undefined
    exportResult.value = await sessionStore.exportFixture(session.value.session_id, name)
  } catch (error) {
    console.error('Error exporting fixture:', error)
    errorMessage.value = `Error exporting fixture: ${error.data?.detail || error.message || 'Unknown error'}`
  } finally {
    isExporting.value = false
  }
}

// Reset state
function resetState() {
  confirmationView.value = null
  isPerformingAction.value = false
  loadingMessage.value = ''
  errorMessage.value = ''
  descendants.value = []
  isLoadingDescendants.value = false
  historyArchivesStatus.value = { has_history: false, has_archives: false }
  isLoadingStatus.value = false
  reparentGroups.value = []
  isLoadingReparentTargets.value = false
  reparentError.value = ''
  selectedReparentTargetId.value = undefined
  exportName.value = ''
  isExporting.value = false
  exportResult.value = null
}

// Handle modal hidden event
function onModalHidden() {
  resetState()
  session.value = null
  uiStore.hideModal()
}

// Watch for modal show requests from UI store
watch(
  () => uiStore.currentModal,
  (modal) => {
    if (modal?.name === 'manage-session' && modalInstance) {
      const data = modal.data || {}
      session.value = data.session
      resetState()
      openedFromPortfolio.value = data.fromPortfolio ?? router.currentRoute.value.name === 'portfolio'
      portfolioNotify = typeof data.notify === 'function' ? data.notify : null
      modalInstance.show()

      // Fetch history/archives status
      if (session.value?.session_id) {
        isLoadingStatus.value = true
        sessionStore.checkHistoryArchivesStatus(session.value.session_id)
          .then(status => {
            historyArchivesStatus.value = status
          })
          .catch(err => {
            console.warn('Failed to check history/archives status:', err)
          })
          .finally(() => {
            isLoadingStatus.value = false
          })
      }
    }
  }
)

// Initialize Bootstrap modal
onMounted(() => {
  clockTimer = setInterval(() => { nowMs.value = Date.now() }, 1000)
  if (modalElement.value) {
    import('bootstrap/js/dist/modal').then(({ default: Modal }) => {
      modalInstance = new Modal(modalElement.value)
      modalElement.value.addEventListener('hidden.bs.modal', onModalHidden)
    })
  }
})

// Cleanup
onUnmounted(() => {
  if (clockTimer) clearInterval(clockTimer)
  if (modalElement.value) {
    modalElement.value.removeEventListener('hidden.bs.modal', onModalHidden)
  }
  if (modalInstance) {
    modalInstance.dispose()
  }
})
</script>

<style scoped>
.danger-zone-header,
.knowledge-section-header {
  margin-top: 0.5rem;
}

.text-start {
  text-align: left !important;
}

.reparent-target-list {
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid var(--bs-border-color);
  border-radius: 0.375rem;
}

.reparent-target-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0.4rem 0.5rem;
  cursor: pointer;
  font-size: 0.9rem;
  border-bottom: 1px solid var(--bs-border-color);
}

.reparent-project-head {
  padding: 8px 8px 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--bs-secondary-color);
  border-top: 1px solid var(--bs-border-color);
}

.reparent-target-item {
  min-height: 44px;
}

.reparent-target-item.disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.reparent-target-item:focus-visible {
  outline: 2px solid var(--bs-primary);
  outline-offset: -2px;
}

.reparent-target-item:last-child {
  border-bottom: none;
}

.reparent-target-item:hover {
  background-color: var(--bs-secondary-bg);
}

.reparent-target-item.selected {
  background-color: var(--bs-primary-bg-subtle);
  color: var(--bs-primary);
}

.target-type-icon {
  font-size: 0.7rem;
  opacity: 0.6;
  flex-shrink: 0;
}
</style>
