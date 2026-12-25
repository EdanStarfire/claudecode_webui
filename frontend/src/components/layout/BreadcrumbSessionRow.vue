<template>
  <div>
    <div
      class="bc-session-card"
      :class="{ current: isCurrent, child: depth > 0 }"
      role="button"
      :aria-label="`Select agent ${displayName}${isUnreviewed ? ' (new since last viewed)' : ''}`"
      :title="chipTooltip"
      @click="handleClick"
    >
      <span class="status-sq" :class="[statusClass, { unread: isUnreviewed }]"></span>

      <span class="chip-text">
        <span class="chip-name">{{ displayName }}</span>
        <span v-if="secondaryText" class="chip-secondary">— {{ secondaryText }}</span>
      </span>

      <span v-if="alertType" class="chip-alert" :class="alertType">{{ alertType === 'error' ? '!' : '?' }}</span>
    </div>

    <div v-if="hasChildren" class="bc-session-children">
      <BreadcrumbSessionRow
        v-for="childId in sortedChildIds"
        :key="childId"
        :session="sessionStore.getSession(childId)"
        :depth="depth + 1"
        @select="$emit('select', $event)"
      />
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useSessionState } from '@/composables/useSessionState'
import { compareAgents } from '@/utils/agentSort'

defineOptions({ name: 'BreadcrumbSessionRow' })

const props = defineProps({
  session: { type: Object, required: true },
  depth: { type: Number, default: 0 }
})

const emit = defineEmits(['select'])

const sessionStore = useSessionStore()
const uiStore = useUIStore()
const { isError, isPaused } = useSessionState(computed(() => props.session))

const isCurrent = computed(() => props.session.session_id === sessionStore.currentSessionId)

const displayName = computed(() => props.session.name || props.session.role || 'Agent')
const secondaryText = computed(() => {
  if (props.session.sdk_generated_name) return props.session.sdk_generated_name
  const role = props.session.role
  if (!role || role === displayName.value) return null
  return role
})

const statusClass = computed(() => {
  const state = props.session.state
  if (state === 'error') return 'error'
  if (state === 'starting') return 'starting'
  if (state === 'active' && props.session.is_processing) return 'active-processing'
  if (state === 'active') return 'active'
  if (state === 'paused') return 'paused'
  if (state === 'terminating') return 'terminating'
  if (state === 'terminated') return 'terminated'
  return 'created'
})

const statusText = computed(() => {
  const state = props.session.state
  if (state === 'active' && props.session.is_processing) return 'Processing...'
  if (state === 'active') return 'Idle'
  if (state === 'paused') return 'Awaiting input'
  if (state === 'error') return 'Error'
  if (state === 'terminated') return 'Stopped'
  if (state === 'starting') return 'Starting...'
  if (state === 'created') return 'Ready'
  return state || 'Unknown'
})

const alertType = computed(() => {
  if (isError.value) return 'error'
  if (isPaused.value) return 'permission'
  return null
})

const isUnreviewed = computed(() => sessionStore.isUnreviewed(props.session.session_id))

const childIds = computed(() =>
  (props.session.child_minion_ids || []).filter(id => sessionStore.getSession(id))
)

const hasChildren = computed(() => childIds.value.length > 0)

const sortedChildIds = computed(() => {
  const mode = uiStore.agentSort
  return [...childIds.value].sort((a, b) => {
    const sa = sessionStore.getSession(a)
    const sb = sessionStore.getSession(b)
    return compareAgents(mode, sa, sb, {
      nameOf: s => s.name,
      orderOf: s => s.order,
      idOf: s => s.session_id
    })
  })
})

const chipTooltip = computed(() => {
  const parts = [displayName.value]
  if (props.session.role && props.session.role !== displayName.value) parts.push(`Role: ${props.session.role}`)
  if (props.session.sdk_generated_name) parts.push(`Title: ${props.session.sdk_generated_name}`)
  parts.push(`Status: ${statusText.value}`)
  return parts.join('\n')
})

function handleClick() {
  emit('select', props.session.session_id)
}
</script>

<style scoped>
.bc-session-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 3px 10px;
  margin-bottom: 2px;
  border-radius: 3px;
  border: 1px solid var(--bs-border-color);
  background: var(--bs-tertiary-bg);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}

.bc-session-card:hover {
  border-color: #93c5fd;
  background: var(--bs-secondary-bg);
}

.bc-session-card.current {
  border-color: #3b82f6;
  box-shadow: 0 0 0 1px #3b82f6;
}

.bc-session-card.child {
  background: var(--bs-secondary-bg);
}

.status-sq {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  flex-shrink: 0;
}

.status-sq.created      { background: #94a3b8; }
.status-sq.starting     { background: #3b82f6; }
.status-sq.active       { background: #22c55e; }
.status-sq.active-processing { background: #8b5cf6; }
.status-sq.paused       { background: #f59e0b; }
.status-sq.terminating  { background: #f97316; }
.status-sq.terminated   { background: #cbd5e1; }
.status-sq.error        { background: #ef4444; }
.status-sq.unread       { background: var(--color-unread); }

.chip-text {
  flex: 1;
  display: flex;
  flex-direction: row;
  align-items: baseline;
  gap: 4px;
  overflow: hidden;
  min-width: 0;
}

.chip-name {
  font-size: 11px;
  line-height: 1.15;
  flex-shrink: 0;
  max-width: 60%;
  font-weight: 500;
  color: var(--bs-emphasis-color);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-secondary {
  font-size: 10.5px;
  line-height: 1.15;
  color: var(--bs-secondary-color);
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-alert {
  flex-shrink: 0;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  font-size: 8px;
  font-weight: 700;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}

.chip-alert.error { background: #ef4444; }
.chip-alert.permission { background: #f59e0b; }

.bc-session-children {
  margin-left: 18px;
  padding-left: 10px;
  border-left: 1px dashed var(--bs-border-color);
}
</style>
