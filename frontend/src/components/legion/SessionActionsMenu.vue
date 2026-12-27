<template>
  <span class="position-relative d-inline-block" ref="menuRef">
    <button
      type="button"
      class="btn btn-sm btn-link session-actions-toggle"
      title="Session actions"
      aria-label="Session actions"
      @click.stop="toggleOpen"
    >
      <svg class="session-actions-icon" width="14" height="14" viewBox="0 0 4 16" aria-hidden="true">
        <circle cx="2" cy="2" r="2" fill="currentColor" />
        <circle cx="2" cy="8" r="2" fill="currentColor" />
        <circle cx="2" cy="14" r="2" fill="currentColor" />
      </svg>
    </button>

    <div
      v-if="open"
      class="session-actions-popover card shadow"
      role="menu"
      aria-label="Session actions"
      @click.stop
    >
      <button
        v-if="canMarkRead"
        type="button"
        class="session-actions-item"
        role="menuitem"
        :disabled="liveSession?.is_processing"
        @click="runAction(handleMarkRead)"
      >
        <i class="bi bi-envelope-open me-2"></i>Mark Read
      </button>
      <button
        v-if="canMarkUnread"
        type="button"
        class="session-actions-item"
        role="menuitem"
        :disabled="liveSession?.is_processing"
        @click="runAction(handleMarkUnread)"
      >
        <i class="bi bi-envelope-exclamation me-2"></i>Mark Unread
      </button>
      <button
        type="button"
        class="session-actions-item"
        role="menuitem"
        @click="runAction(showEditModal)"
      >
        <i class="bi bi-gear me-2"></i>Edit Session
      </button>
      <button
        type="button"
        class="session-actions-item"
        role="menuitem"
        @click="runAction(showManageModal)"
      >
        <i class="bi bi-tools me-2"></i>Manage Session
      </button>
      <button
        type="button"
        class="session-actions-item"
        role="menuitem"
        @click="runAction(newSessionFromConfig)"
      >
        <i class="bi bi-magic me-2"></i>New Session From This Configuration
      </button>

      <template v-if="projectId">
        <div class="session-actions-divider"></div>
        <div class="session-actions-heading">Move to</div>
        <button
          v-for="option in moveToOptions"
          :key="option.groupId ?? 'unassigned'"
          type="button"
          class="session-actions-item"
          role="menuitem"
          @click="runAction(() => moveToGroup(option.groupId))"
        >
          {{ option.name }}
        </button>
      </template>

      <!-- Issue #2556: global group (read / assign; groups are managed in the Portfolio) -->
      <template v-if="canGlobalGroup">
        <div class="session-actions-divider"></div>
        <div class="session-actions-heading">Global group</div>
        <template v-if="!creating">
          <button
            v-for="option in globalGroupOptions"
            :key="option.groupId ?? 'none'"
            type="button"
            class="session-actions-item"
            role="menuitem"
            :data-testid="`global-move-${option.groupId ?? 'none'}`"
            @click="runAction(() => moveToGlobalGroup(option.groupId))"
          >
            {{ option.name }}
          </button>
          <button type="button" class="session-actions-item" role="menuitem" data-testid="global-move-new" @click="beginCreate">
            New global group…
          </button>
        </template>
        <form v-else class="session-actions-new" data-testid="global-new-form" @submit.prevent="commitCreate">
          <input
            ref="newInput"
            v-model="newName"
            type="text"
            maxlength="100"
            class="form-control form-control-sm"
            aria-label="New global group name"
            :aria-invalid="newError ? 'true' : null"
            data-testid="global-new-name"
            @keydown.esc.stop.prevent="creating = false"
          >
          <p v-if="newError" class="session-actions-error" role="alert" data-testid="global-new-error">{{ newError }}</p>
          <div class="d-flex gap-1 mt-1">
            <button type="button" class="btn btn-sm btn-outline-secondary py-0" @click="creating = false">Cancel</button>
            <button type="submit" class="btn btn-sm btn-primary py-0" :disabled="!!newError || busy" data-testid="global-new-create">Create and move</button>
          </div>
        </form>
      </template>
    </div>
  </span>
</template>

<script setup>
import { ref, computed, nextTick, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { useSessionStore, buildSeedSessionRoute } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useProjectStore } from '@/stores/project'
import { useGlobalGroupsStore } from '@/stores/globalGroups'

const props = defineProps({
  sessionId: {
    type: String,
    required: true
  },
  projectId: {
    type: String,
    default: null
  }
})

const router = useRouter()
const sessionStore = useSessionStore()
const uiStore = useUIStore()
const projectStore = useProjectStore()
const globalStore = useGlobalGroupsStore()

const menuRef = ref(null)
const open = ref(false)

const liveSession = computed(() => sessionStore.getSession(props.sessionId))

// Issue #1597/#1646: same visibility rules as the old node-action buttons
const isUnreviewed = computed(() => sessionStore.isUnreviewed(props.sessionId))
const hasFinishedTurn = computed(() => sessionStore.hasFinishedTurn(props.sessionId))
const canMarkUnread = computed(() => hasFinishedTurn.value && !isUnreviewed.value)
const canMarkRead = computed(() => hasFinishedTurn.value && isUnreviewed.value)

const project = computed(() => props.projectId ? projectStore.getProject(props.projectId) : null)

const currentGroupId = computed(() =>
  project.value?.kanban_group_assignments?.[props.sessionId] || 'unassigned'
)

// "Move to" lists Unassigned plus the project's kanban groups, minus the session's current group
const moveToOptions = computed(() => {
  const options = []
  if (currentGroupId.value !== 'unassigned') {
    options.push({ groupId: null, name: 'Unassigned' })
  }
  for (const group of project.value?.kanban_groups || []) {
    if (group.group_id !== currentGroupId.value) {
      options.push({ groupId: group.group_id, name: group.name })
    }
  }
  return options
})

// Issue #2556: "Global group" items (any non-ephemeral session). "New global group…" asks for a name inline, then creates the
// group and moves this session (the same store calls and name rule as the Portfolio dialog).
const canGlobalGroup = computed(() => !!liveSession.value && !liveSession.value.is_ephemeral)
const currentGlobalId = computed(() => globalStore.byId.has(liveSession.value?.global_group_id) ? liveSession.value.global_group_id : null)
const globalGroupOptions = computed(() => {
  const options = []
  if (currentGlobalId.value) options.push({ groupId: null, name: 'No global group' })
  for (const g of globalStore.groups) if (g.group_id !== currentGlobalId.value) options.push({ groupId: g.group_id, name: g.name })
  return options
})
const creating = ref(false)
const newName = ref('')
const busy = ref(false)
const newInput = ref(null)
const newError = computed(() => (newName.value === '' ? null : globalStore.nameError(newName.value)))
async function beginCreate() {
  creating.value = true
  newName.value = ''
  await nextTick()
  newInput.value?.focus()
}
async function commitCreate() {
  if (busy.value || globalStore.nameError(newName.value)) return
  busy.value = true
  try {
    const group = await globalStore.createGroup(newName.value.trim())
    await globalStore.assignMembers([props.sessionId], group.group_id)
    open.value = false
  } catch (e) {
    console.error('Failed to create global group:', e)
    globalStore.fetchGroups()
  } finally {
    busy.value = false
  }
}
async function moveToGlobalGroup(groupId) {
  try {
    await globalStore.assignMembers([props.sessionId], groupId)
  } catch (e) {
    console.error('Failed to move session to global group:', e)
    globalStore.fetchGroups()
  }
}

function toggleOpen() {
  open.value = !open.value
  creating.value = false
}

function runAction(fn) {
  open.value = false
  creating.value = false
  fn()
}

function showEditModal() {
  router.push(`/settings/session/${props.sessionId}/general`)
}

function showManageModal() {
  const session = sessionStore.sessions.get(props.sessionId)
  if (session) {
    uiStore.showModal('manage-session', { session })
  }
}

async function handleMarkUnread() {
  try {
    await sessionStore.markUnread(props.sessionId)
  } catch (e) {
    console.error('Failed to mark unread:', e)
  }
}

async function handleMarkRead() {
  try {
    await sessionStore.markRead(props.sessionId)
  } catch (e) {
    console.error('Failed to mark read:', e)
  }
}

// New session seeded from this session's configuration (issue #2164)
async function newSessionFromConfig() {
  if (!liveSession.value) return
  try {
    await sessionStore.fetchSessionDetails(props.sessionId)
  } catch (e) {
    console.error('Failed to refresh session before seeding new session:', e)
  }
  const source = liveSession.value
  if (!source) return
  router.push(buildSeedSessionRoute(source))
}

async function moveToGroup(groupId) {
  if (!props.projectId) return
  try {
    await projectStore.assignSessionKanbanGroup(props.projectId, props.sessionId, groupId)
  } catch (e) {
    console.error('Failed to move session to kanban group:', e)
  }
}

function handleClickOutside(event) {
  if (open.value && menuRef.value && !menuRef.value.contains(event.target)) {
    open.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside)
})

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside)
})
</script>

<style scoped>
.session-actions-toggle {
  line-height: 1;
  color: var(--bs-secondary-color);
  border-radius: 4px;
  padding: 0.25rem;
}

.session-actions-toggle:hover,
.session-actions-toggle:focus-visible {
  color: var(--bs-body-color);
  background-color: var(--bs-secondary-bg);
}

.session-actions-icon {
  flex-shrink: 0;
  color: inherit;
}

.session-actions-popover {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 1060;
  width: 220px;
  padding: 0.25rem 0;
}

.session-actions-item {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 0.4rem 0.75rem;
  background: none;
  border: none;
  text-align: left;
  font-size: 0.85rem;
  color: var(--bs-body-color);
  cursor: pointer;
}

.session-actions-item:hover:not(:disabled) {
  background-color: var(--bs-secondary-bg);
}

.session-actions-new { padding: 0.25rem 0.75rem; }
.session-actions-error { margin: 0.25rem 0 0; font-size: 0.75rem; color: var(--bs-danger-text-emphasis, var(--bs-danger)); }

.session-actions-item:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.session-actions-divider {
  border-top: 1px solid var(--bs-border-color);
  margin: 0.25rem 0;
}

.session-actions-heading {
  padding: 0.2rem 0.75rem;
  font-size: 0.7rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  color: var(--bs-secondary-color);
}
</style>
