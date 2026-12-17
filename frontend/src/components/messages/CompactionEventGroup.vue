<template>
  <!-- Issue #2415: a group that is still open (in progress) or ended without a continuation
       (interrupted/failed) is one collapsed row in the existing compaction-status look; it
       upgrades to the banner below reactively. -->
  <div v-if="!isComplete" :data-compaction-state="state">
    <SystemMessage
      :message="messages[0]"
      :label="state === 'in_progress' ? 'Context compaction in progress...' : 'Context compaction interrupted'"
    />
    <HookPillStrip v-if="preCompactHooks.length" :hooks="preCompactHooks" align="center" />
  </div>
  <div v-else class="msg-wrapper msg-system compaction-root">
    <div class="msg-pill pill-compaction" @click="toggleCollapse" style="cursor: pointer;">
      <span class="pill-icon">&#x1F5DC;&#xFE0F;</span>
      <span class="pill-text">Context Compaction Event</span>
      <span class="pill-badge">{{ formatTokenCount(preTokens) }}</span>
      <span class="pill-sep">&middot;</span>
      <span class="pill-time">{{ formattedTimestamp }}</span>
      <!-- Issue #1628: Summary sub-pill (hidden when disabled) -->
      <span
        v-if="summaryStatus !== 'disabled'"
        class="pill-summary-status"
        :class="summaryStatus"
        @click.stop="summaryStatus === 'ready' ? openSummary($event) : undefined"
      >
        <span v-if="summaryStatus === 'pending'" class="spinner"></span>
        <span v-if="summaryStatus === 'pending'"> Distilling&hellip;</span>
        <span v-else-if="summaryStatus === 'ready'">&#x1F4CB; View summary</span>
        <span v-else-if="summaryStatus === 'failed'">&#x26A0; Summary unavailable</span>
      </span>
      <span class="pill-chevron" :class="{ expanded: isOpen }">&#x25B6;</span>
    </div>

    <!-- PreCompact hook indicators (Issue #1350) -->
    <HookPillStrip v-if="preCompactHooks.length" :hooks="preCompactHooks" align="center" />

    <!-- Expanded detail -->
    <div v-if="isOpen" class="compaction-detail">
      <!-- Compaction Metadata -->
      <div class="detail-section">
        <div class="detail-label">Trigger</div>
        <div class="detail-value">{{ compactMetadata.trigger || 'auto' }}</div>
      </div>
      <div class="detail-section">
        <div class="detail-label">Pre-compaction</div>
        <div class="detail-value">{{ formatTokenCount(preTokens) }}</div>
      </div>
      <div v-if="compactMetadata.post_tokens" class="detail-section">
        <div class="detail-label">Post-compaction</div>
        <div class="detail-value">{{ formatTokenCount(compactMetadata.post_tokens) }}</div>
      </div>

      <!-- Issue #1628: Pre-compaction summary section -->
      <div v-if="summaryStatus !== 'disabled'" class="summary-link-section">
        <div class="detail-label">Pre-compaction summary</div>
        <a
          v-if="summaryStatus === 'ready'"
          class="summary-link"
          @click.stop="openSummary($event)"
        >&#x1F4CB; View distilled summary</a>
        <div v-else-if="summaryStatus === 'pending'" class="summary-empty">
          <span class="spinner"></span>&nbsp;Distillation in progress — will appear here when ready.
        </div>
        <div v-else-if="summaryStatus === 'failed'" class="summary-failed">
          Distillation failed; see server logs. Session continues normally.
        </div>
      </div>

      <!-- Continuation Message -->
      <div class="continuation-section">
        <div class="detail-label">Continuation Message</div>
        <pre class="continuation-text">{{ continuationContent }}</pre>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import { formatTimestamp } from '@/utils/time'
import { useResourceStore } from '@/stores/resource'
import { useSessionStore } from '@/stores/session'
import { useMessageStore } from '@/stores/message'
import { isContinuation } from '@/utils/compactionGroups'
import HookPillStrip from './HookPillStrip.vue'
import SystemMessage from './SystemMessage.vue'

const props = defineProps({
  // The whole group span (issue #2415: any length, hooks and repeated statuses included)
  messages: {
    type: Array,
    required: true,
  },
  state: {
    type: String,
    default: 'complete',
  },
  groupKey: {
    type: String,
    default: null,
  },
})

const resourceStore = useResourceStore()
const sessionStore = useSessionStore()
const messageStore = useMessageStore()

// Injected per-instance session id (provided by SessionView via MessageList).
const viewSessionId = inject('viewSessionId', ref(null))

// Issue #1350/#2415: every hook inside the group's span (PreCompact, SessionStart:compact, ...)
const preCompactHooks = computed(() => {
  const sid = viewSessionId.value
  if (!sid || !props.groupKey) return []
  return messageStore.hooksForCompaction(sid, props.groupKey)
})

const isOpen = ref(false)
// Set to true after the 30s pending→failed window elapses with no resource.
const isFailed = ref(false)
let _failTimer = null

function toggleCollapse() {
  isOpen.value = !isOpen.value
}

const isComplete = computed(() => props.state === 'complete')

// Boundary and continuation are found by subtype / prefix: the span has any length.
const boundaryMessage = computed(() => {
  return props.messages.find(m => m.type === 'system' && (m.subtype || m.metadata?.subtype) === 'compact_boundary')
})

const compactMetadata = computed(() => {
  return boundaryMessage.value?.metadata?.init_data?.compact_metadata || {}
})

const preTokens = computed(() => {
  return compactMetadata.value.pre_tokens || 0
})

const continuationMessage = computed(() => {
  return props.messages.find(isContinuation)
})

const continuationContent = computed(() => {
  return continuationMessage.value?.content || ''
})

// Use timestamp from the group's first record
const formattedTimestamp = computed(() => {
  const timestamp = props.messages[0]?.timestamp
  return timestamp ? formatTimestamp(timestamp) : ''
})

// Issue #1628: Timestamp of the compact_boundary message, used for resource correlation.
const boundaryTimestamp = computed(() => {
  return boundaryMessage.value?.timestamp ?? null
})

// Issue #1628: Find the distilled summary resource for this compaction boundary.
// The backend registers it with description="compaction:{int(boundary_ts)}".
const summaryResource = computed(() => {
  const sessionId = viewSessionId.value || sessionStore.currentSessionId
  const bts = boundaryTimestamp.value
  if (!sessionId || bts == null) return null
  const target = `compaction:${Math.floor(bts)}`
  return resourceStore.resourcesBySession.get(sessionId)?.find(r => r.description === target) ?? null
})

// Issue #1628: Whether distillation is disabled in the session's effective config.
const distillationDisabled = computed(() => {
  const sessionId = viewSessionId.value || sessionStore.currentSessionId
  const eff = sessionStore.effectiveConfigBySession?.get(sessionId)
  // If effective config is not yet loaded, assume enabled (default true).
  if (eff == null) return false
  return eff.history_distillation_enabled === false
})

// Issue #1628: State machine for summary affordance display.
// 'disabled' → distillation off, render nothing
// 'ready'    → summary resource is present, show green pill + view link
// 'pending'  → no resource yet and within 30s window, show spinner
// 'failed'   → no resource after 30s, show muted indicator
const summaryStatus = computed(() => {
  if (distillationDisabled.value || !boundaryMessage.value) return 'disabled'
  if (summaryResource.value) return 'ready'
  if (isFailed.value) return 'failed'
  return 'pending'
})

// Issue #1628: Open the summary in ResourceFullView by resource ID.
function openSummary(event) {
  if (event) event.stopPropagation()
  const res = summaryResource.value
  if (!res) return
  const sessionId = viewSessionId.value || sessionStore.currentSessionId
  resourceStore.openFullViewById(res.resource_id, sessionId)
}

// Issue #1628: Start the 30s pending→failed timer on mount if no resource exists yet.
function startFailTimer() {
  if (_failTimer != null || isFailed.value) return
  if (!isComplete.value || summaryResource.value || distillationDisabled.value) return
  const bts = boundaryTimestamp.value
  if (bts == null) {
    isFailed.value = true
    return
  }
  const elapsed = Date.now() / 1000 - bts
  if (elapsed >= 30) {
    isFailed.value = true
  } else {
    const remaining = (30 - elapsed) * 1000
    _failTimer = setTimeout(() => { isFailed.value = true }, remaining)
  }
}

onMounted(startFailTimer)
// Issue #2415: an in-progress pill upgrades to the banner in place (the continuation arrives)
watch(isComplete, startFailTimer)

onUnmounted(() => {
  if (_failTimer != null) {
    clearTimeout(_failTimer)
    _failTimer = null
  }
})

// Format token count with commas
function formatTokenCount(tokens) {
  if (!tokens) return '0 tokens'
  return `${tokens.toLocaleString()} tokens`
}
</script>

<style scoped>
/* Issue #2419: every colour comes from the active theme. The --cmp-* aliases are local to the
   banner and fall back token -> Bootstrap variable -> system colour, so a custom theme that lacks
   a token still renders readable text. The #fff in --cmp-badge-fg is the only literal (last resort). */
.compaction-root {
  --cmp-bg: var(--perm-amber-suggestion-bg, var(--bs-warning-bg-subtle, Canvas));
  --cmp-border: var(--perm-amber-suggestion-border, var(--bs-warning-border-subtle, ButtonBorder));
  --cmp-strong: var(--perm-amber-suggestion-strong, var(--bs-warning-text-emphasis, CanvasText));
  --cmp-muted: var(--bs-secondary-color, GrayText);
  --cmp-divider: color-mix(in srgb, var(--cmp-border) 50%, transparent);
  --cmp-badge-bg: var(--hook-badge-mixed-bg, var(--bs-warning, ButtonText));
  --cmp-badge-fg: var(--hook-badge-text, #fff);
  --cmp-ok-bg: var(--tool-success-bg, var(--bs-success-bg-subtle, Canvas));
  --cmp-ok-border: var(--tool-success-border, var(--bs-success-border-subtle, ButtonBorder));
  --cmp-ok-fg: var(--tool-success-text, var(--bs-success-text-emphasis, CanvasText));
  --cmp-err-bg: var(--tool-error-bg, var(--bs-danger-bg-subtle, Canvas));
  --cmp-err-border: var(--tool-error-border, var(--bs-danger-border-subtle, ButtonBorder));
  --cmp-err-fg: var(--tool-error-text, var(--bs-danger-text-emphasis, CanvasText));
  --cmp-link-bg: var(--hook-mixed-bg, var(--bs-warning-bg-subtle, Canvas));
  --cmp-link-border: var(--hook-mixed-border, var(--bs-warning-border-subtle, ButtonBorder));
  --cmp-link-fg: var(--hook-mixed-text, var(--bs-warning-text-emphasis, CanvasText));
  --cmp-surface: var(--bs-body-bg, Canvas);
  --cmp-surface-border: var(--bs-border-color, ButtonBorder);
  --cmp-text: var(--bs-body-color, CanvasText);
}

.msg-wrapper {
  padding: 8px 16px;
}

.msg-system {
  display: flex;
  flex-direction: column;
  align-items: center;
}

/* Issue #2424: the pill wraps instead of clipping the timestamp / summary chip on a phone */
.msg-pill {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 4px 6px;
  padding: 4px 14px;
  background: var(--bs-secondary-bg);
  border: 1px solid var(--bs-border-color);
  border-radius: 20px;
  max-width: 100%;
}

.pill-compaction {
  background: var(--cmp-bg);
  border-color: var(--cmp-border);
}

.pill-icon {
  font-size: 12px;
}

.pill-text {
  font-size: 12px;
  color: var(--cmp-muted);
  white-space: nowrap;
}

.pill-badge {
  font-size: 10px;
  font-weight: 600;
  background: var(--cmp-badge-bg);
  color: var(--cmp-badge-fg);
  border: 1px solid transparent;
  padding: 1px 6px;
  border-radius: 8px;
}

.pill-sep {
  font-size: 12px;
  color: var(--cmp-muted);
}

.pill-time {
  font-size: 11px;
  color: var(--cmp-muted);
  white-space: nowrap;
}

.pill-chevron {
  font-size: 8px;
  color: var(--cmp-muted);
  transition: transform 0.2s;
}

.pill-chevron.expanded {
  transform: rotate(90deg);
}

/* Issue #1628: Summary sub-pill. Every state keeps a 1px border so its shape survives forced-colors. */
.pill-summary-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 1px 8px;
  border: 1px solid transparent;
  border-radius: 12px;
  font-size: 10px;
  font-weight: 600;
}

.pill-summary-status.ready {
  background: var(--cmp-ok-bg);
  border-color: var(--cmp-ok-border);
  color: var(--cmp-ok-fg);
  cursor: pointer;
}

.pill-summary-status.ready:hover {
  background: color-mix(in srgb, var(--cmp-ok-border) 25%, var(--cmp-ok-bg));
}

.pill-summary-status.pending {
  background: var(--bs-secondary-bg);
  border-color: var(--bs-border-color);
  color: var(--bs-secondary-color);
}

.pill-summary-status.failed {
  background: var(--cmp-err-bg);
  border-color: var(--cmp-err-border);
  color: var(--cmp-err-fg);
}

/* Spinner */
.spinner {
  display: inline-block;
  width: 8px;
  height: 8px;
  border: 1.5px solid color-mix(in srgb, currentColor 30%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* Expanded detail panel */
.compaction-detail {
  margin-top: 8px;
  padding: 12px 16px;
  background: var(--cmp-bg);
  border: 1px solid var(--cmp-border);
  border-radius: 8px;
  max-width: 600px;
  width: 100%;
  font-size: 13px;
}

.detail-section {
  display: flex;
  justify-content: space-between;
  padding: 4px 0;
  border-bottom: 1px solid var(--cmp-divider);
}

.detail-section:last-of-type {
  border-bottom: none;
}

.detail-label {
  font-weight: 600;
  color: var(--cmp-strong);
  font-size: 12px;
}

.detail-value {
  color: var(--cmp-strong);
  font-size: 12px;
}

/* Issue #1628: Summary link section */
.summary-link-section {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--cmp-divider);
}

.summary-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  margin-top: 4px;
  background: var(--cmp-link-bg);
  border: 1px solid var(--cmp-link-border);
  border-radius: 6px;
  color: var(--cmp-link-fg);
  text-decoration: none;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.summary-link:hover {
  background: color-mix(in srgb, var(--cmp-link-border) 20%, var(--cmp-link-bg));
}

.summary-empty,
.summary-failed {
  margin-top: 4px;
  padding: 8px 12px;
  background: var(--cmp-surface);
  border: 1px dashed var(--cmp-surface-border);
  border-radius: 6px;
  color: var(--cmp-muted);
  font-size: 12px;
}

.summary-failed {
  border-color: var(--cmp-err-border);
  background: var(--cmp-err-bg);
  color: var(--cmp-err-fg);
}

.continuation-section {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--cmp-divider);
}

.continuation-text {
  margin-top: 4px;
  padding: 8px;
  background: var(--cmp-surface);
  border: 1px solid var(--cmp-surface-border);
  border-radius: 6px;
  color: var(--cmp-text);
  max-height: 300px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-wrap: break-word;
  font-size: 12px;
  line-height: 1.4;
  font-family: 'Courier New', monospace;
}

/* Issue #2424: phone widths. Two-line pill gets a softer radius; the title may wrap. */
@media (max-width: 600px) {
  .msg-pill {
    border-radius: 14px;
  }

  .pill-text {
    white-space: normal;
  }

  /* a dot left dangling at the start of the wrapped line adds nothing */
  .pill-sep {
    display: none;
  }
}

/* Forced colours: the system supplies the colours, borders keep the shapes. */
@media (forced-colors: active) {
  .msg-pill,
  .pill-badge,
  .pill-summary-status,
  .compaction-detail,
  .summary-link,
  .summary-empty,
  .summary-failed,
  .continuation-text {
    border: 1px solid CanvasText;
  }

  .pill-summary-status.ready {
    background: Highlight;
    color: HighlightText;
    border-color: Highlight;
  }
}
</style>
