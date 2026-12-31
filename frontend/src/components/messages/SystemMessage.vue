<template>
  <div class="msg-wrapper msg-system">
    <div
      class="msg-pill"
      :class="pillClass"
      @click="toggleExpand"
    >
      <!-- Agent Spawned -->
      <template v-if="subtype === 'task_started'">
        <i class="bi bi-play-circle-fill pill-icon task-icon-started"></i>
        <span class="pill-text">{{ displayContent }}</span>
        <span v-if="taskTypeLabel" class="pill-badge pill-badge-muted">{{ taskTypeLabel }}</span>
      </template>

      <!-- Agent Progress -->
      <template v-else-if="subtype === 'task_progress'">
        <i class="bi bi-fast-forward-fill pill-icon task-icon-progress"></i>
        <span class="pill-text">{{ displayContent }}</span>
        <span v-if="lastToolName" class="pill-badge pill-badge-muted">{{ lastToolName }}</span>
      </template>

      <!-- Agent Completed/Failed/Stopped -->
      <template v-else-if="subtype === 'task_notification'">
        <i class="bi pill-icon" :class="notificationIconClass"></i>
        <span class="pill-text">{{ displayContent }}</span>
      </template>

      <!-- API Retry Progress -->
      <template v-else-if="isApiRetry">
        <i class="bi bi-arrow-clockwise pill-icon retry-icon"></i>
        <span class="pill-text">Retrying API connection...</span>
        <span v-if="retryBadge" class="pill-badge pill-badge-retry">{{ retryBadge }}</span>
      </template>

      <!-- Session Failed -->
      <template v-else-if="isSessionFailed">
        <span class="pill-icon">&#x26A0;&#xFE0F;</span>
        <span class="pill-text">{{ props.message.content }}</span>
      </template>

      <!-- Default system messages -->
      <template v-else>
        <span v-if="isStderr" class="pill-icon">&#x26A0;&#xFE0F;</span>
        <span v-else-if="isCompactionStatus || label" class="pill-icon">&#x1F5DC;&#xFE0F;</span>
        <span v-else-if="isHook" class="pill-icon">&#x2699;&#xFE0F;</span>
        <span class="pill-text">{{ displayContent || fallbackLabel }}</span>
      </template>

      <!-- Cross-session badge -->
      <span v-if="isCrossSession" class="pill-badge pill-badge-session" :title="taskSessionId">
        {{ truncatedSessionId }}
      </span>

      <span class="pill-time">{{ formattedTimestamp }}</span>
      <span class="pill-chevron" :class="{ 'chevron-open': expanded }">&#x25B6;</span>
    </div>
    <div v-if="isHook && expanded" class="hook-detail">
      <pre class="hook-json">{{ hookJson }}</pre>
    </div>
    <div
      v-if="isSessionFailed && (sessionFailedSubtype || sessionFailedTerminalReason)"
      class="session-failed-reason"
    >
      <span v-if="sessionFailedTerminalReason" class="pill-badge pill-badge-error-reason">
        Terminal: {{ sessionFailedTerminalReason }}<template v-if="sessionFailedApiErrorStatus"> (HTTP {{ sessionFailedApiErrorStatus }})</template>
      </span>
      <span v-else-if="sessionFailedSubtype" class="pill-badge pill-badge-error-reason">
        {{ sessionFailedSubtype }}
      </span>
    </div>
    <div v-if="isSessionFailed && sessionFailedDetails" class="session-failed-toggle">
      <button class="details-toggle-btn" @click.stop="toggleExpand">
        {{ expanded ? 'Hide details' : 'Show details' }}
      </button>
    </div>
    <div v-if="isSessionFailed && expanded && sessionFailedErrorList.length" class="result-errors">
      <div v-for="(err, i) in sessionFailedErrorList" :key="i" class="result-error-item">
        {{ err }}
      </div>
    </div>
    <div v-if="isSessionFailed && expanded && sessionFailedDetails" class="session-failed-detail">
      <pre class="error-detail-pre">{{ sessionFailedDetails }}</pre>
    </div>
    <div v-if="isGenericDetail && expanded" class="raw-detail">
      <pre class="raw-json">{{ rawJson }}</pre>
    </div>
    <div v-if="structuredOutputProblem" class="result-errors" data-testid="structured-output-problem">
      <div class="result-error-item">{{ structuredOutputProblem }}</div>
    </div>
    <div v-if="resultErrors.length" class="result-errors">
      <div v-for="(err, i) in resultErrors" :key="i" class="result-error-item">
        {{ err }}
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { formatTimestamp } from '@/utils/time'
import { useSessionStore } from '@/stores/session'

const props = defineProps({
  message: {
    type: Object,
    required: true
  },
  // Issue #2415: CompactionEventGroup renders an open/interrupted compaction group with this row
  // (the unchanged compaction status look) and its own wording.
  label: {
    type: String,
    default: null
  }
})

const sessionStore = useSessionStore()
const expanded = ref(false)

const formattedTimestamp = computed(() => {
  return formatTimestamp(props.message.timestamp)
})

const subtype = computed(() => props.message.metadata?.subtype)

// Task-specific computed properties
const taskType = computed(() => props.message.metadata?.task_type)
const taskTypeLabel = computed(() => {
  const typeMap = {
    'in_process_teammate': 'teammate',
    'subprocess': 'subprocess',
  }
  return typeMap[taskType.value] || taskType.value
})
const lastToolName = computed(() => props.message.metadata?.last_tool_name)
const taskStatus = computed(() => props.message.metadata?.status)
const taskSessionId = computed(() => props.message.metadata?.task_session_id)

// Cross-session detection
const isCrossSession = computed(() => {
  if (!taskSessionId.value) return false
  const currentSession = sessionStore.sessions.get(sessionStore.currentSessionId)
  const currentCcSessionId = currentSession?.claude_code_session_id
  if (!currentCcSessionId) return false
  return taskSessionId.value !== currentCcSessionId
})

const truncatedSessionId = computed(() => {
  if (!taskSessionId.value) return ''
  return taskSessionId.value.length > 12
    ? taskSessionId.value.substring(0, 12) + '...'
    : taskSessionId.value
})

// Task notification icon
const notificationIconClass = computed(() => {
  switch (taskStatus.value) {
    case 'completed': return 'bi-check-circle-fill task-icon-completed'
    case 'failed': return 'bi-x-circle-fill task-icon-failed'
    case 'stopped': return 'bi-dash-circle-fill task-icon-stopped'
    default: return 'bi-info-circle-fill task-icon-progress'
  }
})

// Issue #894: API retry computed properties
const isApiRetry = computed(() => subtype.value === 'api_retry')

const retryBadge = computed(() => {
  if (!isApiRetry.value) return ''
  const attempt = props.message.metadata?.attempt
  const maxRetries = props.message.metadata?.max_retries
  const waitSec = props.message.metadata?.wait_sec
  const parts = []
  if (attempt && maxRetries) parts.push(`${attempt}/${maxRetries}`)
  else if (attempt) parts.push(`attempt ${attempt}`)
  if (waitSec) parts.push(`~${waitSec}s`)
  return parts.join(' · ')
})

// Pill class computation
const pillClass = computed(() => ({
  'pill-compaction': isCompactionStatus.value || !!props.label,
  'pill-stderr': isStderr.value,
  'pill-session-failed': isSessionFailed.value,
  'pill-hook': isHook.value && !isHookError.value,
  'pill-hook-error': isHookError.value,
  'pill-expandable': true,
  'pill-retry': isApiRetry.value,
  'pill-task-started': subtype.value === 'task_started',
  'pill-task-progress': subtype.value === 'task_progress',
  'pill-task-completed': subtype.value === 'task_notification' && taskStatus.value === 'completed',
  'pill-task-failed': subtype.value === 'task_notification' && taskStatus.value === 'failed',
  'pill-task-stopped': subtype.value === 'task_notification' && taskStatus.value === 'stopped',
}))

// Check if this is a compaction status message
const isCompactionStatus = computed(() => {
  return subtype.value === 'status' &&
         props.message.metadata?.init_data?.status === 'compacting'
})

// Check if this is a plain stderr message
const isStderr = computed(() => subtype.value === 'stderr')

// Check if this is a session_failed message
const isSessionFailed = computed(() => subtype.value === 'session_failed')

// Full error detail for session_failed expand section
const sessionFailedDetails = computed(() => props.message.metadata?.error_details || null)

// Issue #1902: structured ResultError fields — additive, only present on messages
// produced after this change shipped. Old session_failed messages simply lack
// these metadata keys, so these all resolve to null/[] and render nothing.
const sessionFailedSubtype = computed(() => props.message.metadata?.error_subtype || null)
const sessionFailedTerminalReason = computed(() => props.message.metadata?.error_terminal_reason || null)
const sessionFailedApiErrorStatus = computed(() => props.message.metadata?.error_api_error_status ?? null)
const sessionFailedErrorList = computed(() => {
  if (!isSessionFailed.value) return []
  return props.message.metadata?.errors || []
})

// Check if this is a hook message (hook_started or hook_response)
const isHook = computed(() => {
  const st = subtype.value
  return st === 'hook_started' || st === 'hook_response'
})

// Check if this is a hook error (non-zero exit code)
const isHookError = computed(() => {
  if (!isHook.value) return false
  if (subtype.value !== 'hook_response') return false
  const exitCode = props.message.metadata?.exit_code ?? props.message.metadata?.init_data?.exit_code ?? props.message.metadata?.init_data?.exitCode
  return exitCode !== undefined && exitCode !== null && exitCode !== 0
})

const displayContent = computed(() => {
  if (props.label) return props.label
  if (isCompactionStatus.value) {
    return 'Context compaction in progress...'
  }
  const content = props.message.content || ''
  // Allow longer display for stderr messages since they often contain important error details
  const maxLen = isStderr.value ? 200 : 80
  if (content.length > maxLen) {
    return content.substring(0, maxLen - 3) + '...'
  }
  return content
})

// Raw hook data for expanded view
const hookJson = computed(() => {
  const data = props.message.metadata?.init_data
  if (!data) return '{}'
  try {
    return JSON.stringify(data, null, 2)
  } catch {
    return String(data)
  }
})

// ResultMessage turn-level errors
const resultErrors = computed(() => {
  if (props.message.type !== 'result') return []
  return props.message.metadata?.errors || []
})

// Issue #2722: a session with an output schema whose turn returned no structured result says so
const structuredOutputProblem = computed(() => {
  if (props.message.type !== 'result') return ''
  const status = props.message.metadata?.structured_output_status
  if (status === 'invalid') return 'Structured output failed: the output did not match the schema after the CLI retried.'
  if (status === 'missing') return 'No structured output was returned. This model or launch path may not support it.'
  return ''
})

// Issue #1746 (stage: layout) follow-up: plain "status" pings and similar generic system
// messages sometimes carry no content at all (known pre-existing gap: loadMessages()'s
// history replay doesn't always populate these the way the realtime stream does — tracked
// separately). Rather than hiding the row or leaving it blank, fall back to "type: subtype"
// so there's still something to anchor to.
const fallbackLabel = computed(() => {
  const type = props.message.type || 'system'
  return subtype.value ? `${type}: ${subtype.value}` : type
})

// Generic raw-JSON detail for subtypes without a dedicated detail view.
// session_failed messages with no error_details fall through here too,
// so the chevron/expand affordance never opens onto an empty panel.
const isGenericDetail = computed(() => {
  if (isHook.value) return false
  if (isSessionFailed.value) return !sessionFailedDetails.value
  return true
})

const rawJson = computed(() => {
  const data = props.message.metadata
  if (!data || Object.keys(data).length === 0) return '{}'
  try {
    return JSON.stringify(data, null, 2)
  } catch {
    return String(data)
  }
})

function toggleExpand() {
  expanded.value = !expanded.value
}
</script>

<style scoped>
.msg-wrapper {
  padding: 8px 16px;
}

.msg-system {
  display: flex;
  flex-direction: column;
  align-items: stretch;
}

/* Issue #1746 (stage: layout) follow-up: reskinned as a muted divider row, bordered
   top and bottom (not a single line cutting left-to-right through the text) — matching
   the "what's happening at this stage" phase-divider look from the reference mockup. */
.msg-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  margin: 0 -16px;
  border-top: 1px solid var(--bs-border-color);
  border-bottom: 1px solid var(--bs-border-color);
}

.pill-time {
  margin-left: auto;
}

.pill-expandable {
  cursor: pointer;
  user-select: none;
}

.pill-expandable:hover .pill-text {
  color: var(--bs-body-color);
}

.pill-hook .pill-text {
  color: var(--bs-link-color);
}

.pill-hook-error .pill-text {
  color: var(--tool-error-text);
}

.pill-stderr .pill-text {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  color: var(--tool-error-text);
  white-space: normal;
  word-break: break-word;
}

.pill-icon {
  font-size: 12px;
}

/* Task icon colors */
.task-icon-started {
  color: var(--tool-success-text);
}

.task-icon-progress {
  color: var(--bs-link-color);
}

.task-icon-completed {
  color: var(--tool-success-text);
}

.task-icon-failed {
  color: var(--tool-error-text);
}

.task-icon-stopped {
  color: var(--hook-pending-text);
}

.pill-text {
  font-size: 12px;
  color: var(--bs-secondary-color);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pill-time {
  font-size: 11px;
  color: var(--bs-secondary-color);
  white-space: nowrap;
}

.pill-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 10px;
  white-space: nowrap;
}

.pill-badge-muted {
  background: var(--bs-tertiary-bg);
  color: var(--bs-secondary-color);
}

.pill-badge-session {
  background: color-mix(in srgb, var(--bs-link-color) 14%, var(--bs-body-bg));
  color: var(--bs-body-color);
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
}

.pill-badge-retry {
  background: var(--hook-pending-bg);
  color: var(--hook-pending-text);
}

.pill-retry .pill-text {
  color: var(--hook-pending-text);
}

.retry-icon {
  color: var(--hook-pending-text);
  animation: spin 1.2s linear infinite;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.pill-chevron {
  font-size: 8px;
  color: var(--bs-secondary-color);
  transition: transform 0.15s ease;
  display: inline-block;
  flex-shrink: 0;
}

.chevron-open {
  transform: rotate(90deg);
}

.result-errors {
  margin-top: 4px;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.result-error-item {
  background: var(--tool-error-bg);
  border: 1px solid var(--tool-error-border);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  color: var(--tool-error-text);
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  word-break: break-word;
  white-space: pre-wrap;
}

.hook-detail {
  margin-top: 4px;
  width: 100%;
}

.hook-json {
  background: var(--tool-bg-header);
  color: var(--tool-text);
  border: 1px solid var(--tool-border);
  border-radius: 8px;
  padding: 10px 14px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre;
  margin: 0;
  max-height: 400px;
  overflow-y: auto;
}

.raw-detail {
  margin-top: 4px;
  width: 100%;
}

.raw-json {
  background: var(--tool-bg-header);
  color: var(--tool-text);
  border: 1px solid var(--tool-border);
  border-radius: 8px;
  padding: 10px 14px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre;
  margin: 0;
  max-height: 400px;
  overflow-y: auto;
}

.pill-session-failed .pill-text {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  color: var(--tool-error-text);
  white-space: normal;
  word-break: break-word;
}

.session-failed-reason {
  margin-top: 4px;
}

.pill-badge-error-reason {
  background: var(--tool-error-bg);
  color: var(--tool-error-text);
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
}

.session-failed-toggle {
  margin-top: 4px;
}

.details-toggle-btn {
  background: none;
  border: none;
  color: var(--tool-error-text);
  font-size: 11px;
  cursor: pointer;
  padding: 0;
  text-decoration: underline;
}

.details-toggle-btn:hover {
  color: var(--bs-body-color);
}

.session-failed-detail {
  margin-top: 4px;
  width: 100%;
}

.error-detail-pre {
  background: var(--tool-error-bg);
  color: var(--tool-error-text);
  border: 1px solid var(--tool-error-border);
  border-radius: 8px;
  padding: 10px 14px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre;
  margin: 0;
  max-height: 400px;
  overflow-y: auto;
}
</style>
