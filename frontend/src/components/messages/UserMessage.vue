<template>
  <div class="msg-wrapper msg-user" data-testid="user-message">
    <CommCard
      v-if="isComm"
      direction="inbound"
      :participant-name="commSenderName"
      :participant-session-id="commSenderSessionId"
      :comm-type="message.metadata.comm.comm_type"
      :summary="message.metadata.comm.summary"
      :origin="message.metadata.comm.origin || null"
      :content="commContent"
      :body-content="commBodyContent"
      :timestamp="message.timestamp"
      :attachments="attachmentsForCard"
      :expanded="messageStore.isCommExpanded(commScopeKey)"
      :self-agent-id="commSenderId"
      @toggle-expand="messageStore.toggleCommExpanded(commScopeKey)"
    />
    <div v-else class="msg-bubble msg-bubble-user">
      <div class="msg-meta">
        <span class="msg-role">user</span>
        <span class="msg-time">{{ formattedTimestamp }}</span>
        <RelayTag v-if="instruction" title="Sent from your Slack self-DM" data-testid="relay-instruction-tag">Slack</RelayTag>
        <CopyLinkButton v-if="messageId" :message-id="messageId" />
      </div>

      <!-- Issue #2637: the owner's reply to a follow-up: a context line, their own words, and the full message folded -->
      <p v-if="followupReply" class="followup-context" data-testid="followup-reply-context">{{ followupReply.context }}</p>

      <!-- Content (attachment section stripped from rendered markdown) -->
      <div v-if="instruction" class="msg-content-row">
        <div class="msg-text relay-instruction-text" data-testid="relay-instruction-text">{{ instruction.text }}</div>
        <button
          class="copy-markdown-btn"
          @click.stop="copyMarkdown"
          :title="copyFeedback ? 'Copied!' : 'Copy markdown'"
          aria-label="Copy raw markdown"
        >
          <svg v-if="copyFeedback" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
          <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
        </button>
      </div>
      <div v-if="followupReply" class="msg-content-row">
        <MarkdownView class="msg-text" :content="followupReply.text" />
      </div>
      <details
        v-if="followupReply"
        class="relay-fold"
        :open="replyFoldOpen"
        data-testid="followup-reply-fold"
        @toggle="onReplyFoldToggle"
      >
        <summary>What the agent received</summary>
        <pre class="relay-fold-body" data-testid="followup-reply-received">{{ message.content }}</pre>
      </details>
      <details
        v-if="instruction"
        class="relay-fold"
        :open="foldOpen"
        data-testid="relay-instruction-fold"
        @toggle="onFoldToggle"
      >
        <summary>What the agent received</summary>
        <pre class="relay-fold-body" data-testid="relay-instruction-received">{{ message.content }}</pre>
      </details>
      <div v-else-if="!followupReply" class="msg-content-row">
        <MarkdownView class="msg-text" ref="contentRef" :content="cleanContent" :self-agent-id="commSenderId" />
        <button
          class="copy-markdown-btn"
          @click.stop="copyMarkdown"
          :title="copyFeedback ? 'Copied!' : 'Copy markdown'"
          aria-label="Copy raw markdown"
        >
          <svg v-if="copyFeedback" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
          <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
        </button>
      </div>

      <!-- Attachment chips (parsed from content; display only — content sent to Claude is unchanged) -->
      <!-- NOTE: Format contract with InputArea.vue: "\n\n---\nAttached files (use Read tool...)\n- name (X KB): path\n  Resource ID: uuid" -->
      <div v-if="attachmentItems.length > 0" class="msg-attachments">
        <AttachmentChip
          v-for="(item, idx) in attachmentItems"
          :key="idx"
          :filename="item.filename"
          :resource-id="item.resourceId"
          :session-id="sessionStore.currentSessionId"
          @preview="openPreview(item)"
        />
      </div>

      <!-- Tool Results (if any) -->
      <div v-if="hasToolResults" class="tool-results mt-2">
        <div class="tool-results-header text-muted small mb-2">
          Tool Results ({{ toolResults.length }})
        </div>
        <div
          v-for="(result, index) in toolResults"
          :key="index"
          class="tool-result-summary"
          :class="result.is_error ? 'result-error' : 'result-success'"
        >
          <div class="d-flex align-items-start gap-2">
            <span>{{ result.is_error ? '✗' : '✓' }}</span>
            <div class="flex-grow-1">
              <small class="text-muted">Tool: {{ result.tool_use_id }}</small>
              <div v-if="result.is_error" class="text-danger small">
                {{ truncate(result.content, 200) }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Hook indicators for UserPromptSubmit events (Issue #1350) -->
    <HookPillStrip v-if="userHooks.length" :hooks="userHooks" align="right" />
  </div>
</template>

<script setup>
import { computed, ref, onUnmounted, inject } from 'vue'
import { formatTimestamp } from '@/utils/time'
import { useResourceImages } from '@/composables/useResourceImages'
import { useSessionStore } from '@/stores/session'
import { useResourceStore } from '@/stores/resource'
import { useMessageStore } from '@/stores/message'
import { getFileIcon } from '@/utils/fileTypes'
import AttachmentChip from '@/components/common/AttachmentChip.vue'
import CommCard from '@/components/common/CommCard.vue'
import MarkdownView from '@/components/common/MarkdownView.vue'
import HookPillStrip from './HookPillStrip.vue'
import CopyLinkButton from './CopyLinkButton.vue'
import RelayTag from '@/components/relay/RelayTag.vue'
import { parseInstruction } from '@/utils/relayInstruction'

const props = defineProps({
  message: {
    type: Object,
    required: true
  }
})

const formattedTimestamp = computed(() => {
  return formatTimestamp(props.message.timestamp)
})

const messageId = computed(() => props.message.message_id || props.message.id || null)
const isComm = computed(() => !!props.message.metadata?.comm)
const commSenderName = computed(() => props.message.metadata?.comm?.from_display_name || 'agent')

const sessionStore = useSessionStore()

// Issue #1843: stable scope key for the CommCard expand/collapse Pinia map — survives
// virtualized-list remount the same way thinkingBlockExpanded's scope keys do.
const commScopeKey = computed(() => props.message.id || props.message.message_id)

// Issue #1843 follow-up: comms persisted before this deploy have no `content` key at all
// in metadata.comm (only from_name/from_display_name/from_minion_id/comm_type existed).
// Distinguish that absence from a *new* comm's legitimately empty content (summary-only
// comms, by design) via key presence, not truthiness — otherwise old comms render
// permanently collapsed ("(no summary)", expand disabled) even though the full text is
// still sitting right there in message.content.
const commContent = computed(() => {
  const comm = props.message.metadata?.comm
  if (!comm) return ''
  return 'content' in comm ? comm.content : props.message.content
})

// Slack instruction (issue #2103 3d-ii): the owner's own text plus a collapsed fold with what the agent
// received. Only for messages the backend tagged `relay_inbound.kind === "instruction"` whose content parses
// strictly; anything else keeps the unchanged bubble. Display only: `message.content` is untouched.
const instruction = computed(() => (
  props.message.metadata?.relay_inbound?.kind === 'instruction' ? parseInstruction(props.message.content) : null
))
const foldKey = computed(() => `relay-fold:${commScopeKey.value}`)
const foldOpen = computed(() => messageStore.isCommExpanded(foldKey.value))
function onFoldToggle(e) { // survives a virtualized-list remount: the state lives in the message store
  if (e.target.open !== foldOpen.value) messageStore.toggleCommExpanded(foldKey.value)
}

// Issue #2637: a reply the owner sent from At a Glance. The record keeps the delivered message (follow-up context
// included) as `content`; the readable view is the follow-up as a short line plus the owner's own text. Display only.
const followupReply = computed(() => {
  const reply = props.message.metadata?.followup_reply
  if (!reply || typeof reply.text !== 'string' || !reply.text) return null
  const what = typeof reply.what === 'string' && reply.what ? reply.what : ''
  return { text: reply.text, context: what ? `Reply to follow-up: ${what}` : 'Reply to a follow-up' }
})
const replyFoldKey = computed(() => `followup-fold:${commScopeKey.value}`)
const replyFoldOpen = computed(() => messageStore.isCommExpanded(replyFoldKey.value))
function onReplyFoldToggle(e) {
  if (e.target.open !== replyFoldOpen.value) messageStore.toggleCommExpanded(replyFoldKey.value)
}

// Slack monitor envelope (issue #2103 3b-i): its fenced JSON entries are not valid markdown (the
// renderer swallows them), so the expanded card shows the delivered text verbatim in a code block.
const commBodyContent = computed(() => {
  const content = props.message.content
  if (props.message.metadata?.relay_inbound?.kind !== 'monitor' || typeof content !== 'string') return content
  const longest = Math.max(0, ...(content.match(/`+/g) || []).map(run => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${content}\n${fence}`
})

// Issue #1714: jump-link to the sender's session when it still exists (from_minion_id
// added in comm_router.py). No fallback to name-based lookup — avoids drift if the
// sender was since renamed.
const commSenderId = computed(() => props.message.metadata?.comm?.from_minion_id || null)
const commSenderSessionId = computed(() => {
  const id = commSenderId.value
  return id && sessionStore.sessions.has(id) ? id : null
})
const resourceStore = useResourceStore()
const messageStore = useMessageStore()

// Issue #1350: hook correlation
const viewSessionId = inject('viewSessionId', null)
const userHooks = computed(() => {
  const sid = viewSessionId?.value
  const msgId = props.message.message_id || props.message.id
  if (!sid || !msgId) return []
  return messageStore.hooksForMessageId(sid, msgId)
})

// Separator used by InputArea.vue when appending the attachment block
const ATTACHMENT_SEPARATOR = '\n\n---\nAttached files (use Read tool to access, or embed via markdown URL):\n'

/**
 * Split raw content into [mainText, attachmentBlock | null].
 * Falls back gracefully if no attachment section is present.
 */
const splitContent = computed(() => {
  const raw = props.message.content || ''
  const idx = raw.indexOf(ATTACHMENT_SEPARATOR)
  if (idx === -1) return { main: raw, block: null }
  return {
    main: raw.slice(0, idx),
    block: raw.slice(idx + ATTACHMENT_SEPARATOR.length)
  }
})

// Content rendered without the attachment section
const cleanContent = computed(() => splitContent.value.main)

/**
 * Parse the attachment block into structured items (regex fallback for old messages).
 * Each line follows: "- <name> (<size> KB): <stored_path>"
 * Optionally followed by "  Resource ID: <uuid>"
 * Falls back to extracting uuid from stored_path URL for gallery resources.
 */
function parseAttachmentsFromContent(content) {
  const idx = content.indexOf(ATTACHMENT_SEPARATOR)
  if (idx === -1) return []
  const block = content.slice(idx + ATTACHMENT_SEPARATOR.length)

  const items = []
  const lines = block.split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // Match: "- filename.ext (10.0 KB): /some/path"
    const entryMatch = line.match(/^- (.+?) \([\d.,]+ [KMG]?B\): (.+)$/)
    if (entryMatch) {
      const filename = entryMatch[1].trim()
      const storedPath = entryMatch[2].trim()
      let resourceId = null

      // Check next line for explicit Resource ID
      if (i + 1 < lines.length) {
        const idMatch = lines[i + 1].match(/^\s+Resource ID:\s+([a-f0-9-]{36})/)
        if (idMatch) {
          resourceId = idMatch[1]
          i++ // consume the Resource ID line
        }
      }

      // Fallback: extract from /api/sessions/{sid}/resources/{uuid} URL
      if (!resourceId) {
        const urlMatch = storedPath.match(/\/resources\/([a-f0-9-]{36})/)
        if (urlMatch) resourceId = urlMatch[1]
      }

      items.push({
        filename,
        storedPath,
        resourceId,
        icon: getFileIcon(filename)
      })
    }
    i++
  }
  return items
}

/**
 * Two-tier attachment rendering:
 * Tier 1: structured metadata from message.metadata.attachments (new messages)
 * Tier 2: regex parse of content block (fallback for old messages)
 */
const attachmentItems = computed(() => {
  if (instruction.value) return [] // the content is the delivered wrapper: its text is not an attachment list
  const meta = props.message?.metadata?.attachments
  if (meta && meta.length > 0) {
    return meta.map(a => ({
      filename: a.filename,
      storedPath: a.stored_path,
      resourceId: a.resource_id,
      icon: getFileIcon(a.filename)
    }))
  }
  return parseAttachmentsFromContent(props.message?.content ?? '')
})

// CommCard's attachment shape mirrors SendCommToolHandler's (per-item sessionId, size,
// mimeType) — inbound comm metadata never carries size/mimeType (see comm_router.py),
// so those are left null here, same as the previous plain-bubble AttachmentChip usage.
const attachmentsForCard = computed(() => attachmentItems.value.map(item => ({
  filename: item.filename,
  resourceId: item.resourceId,
  sessionId: sessionStore.currentSessionId,
  size: null,
  mimeType: null,
})))

function openPreview(item) {
  if (!item.resourceId) return
  resourceStore.openFullViewById(item.resourceId, sessionStore.currentSessionId)
}

const copyFeedback = ref(false)
let copyTimer = null

async function copyMarkdown() {
  await navigator.clipboard.writeText(cleanContent.value)
  copyFeedback.value = true
  clearTimeout(copyTimer)
  copyTimer = setTimeout(() => { copyFeedback.value = false }, 2000)
}

onUnmounted(() => clearTimeout(copyTimer))

// Inline resource image click-to-open
const contentRef = ref(null)
const currentSessionId = computed(() => sessionStore.currentSessionId)
useResourceImages(contentRef, currentSessionId)

const hasToolResults = computed(() => {
  return props.message.metadata?.has_tool_results &&
         props.message.metadata?.tool_results?.length > 0
})

const toolResults = computed(() => {
  return props.message.metadata?.tool_results || []
})

function truncate(text, maxLength) {
  if (!text) return ''
  if (text.length <= maxLength) return text
  return text.substring(0, maxLength) + '...'
}
</script>

<style scoped>
/* Left-aligned, full-bleed user row */
.msg-wrapper {
  padding: 4px 16px;
}

.msg-user {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.msg-meta {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 4px;
}

.msg-role {
  font-size: 12px;
  font-weight: 600;
  color: var(--agent-color-user-accent);
}

.msg-time {
  font-size: 11px;
  color: var(--bs-secondary-color);
}

.msg-bubble {
  align-self: stretch;
  padding: 9px 16px;
  margin: 0 -16px 0 -16px;
  border-left: 4px solid var(--agent-color-user-accent);
  background: var(--row-user-wash);
}

.msg-bubble-user {
  /* Accent/wash now come from .msg-bubble; no additional styling needed */
}

.msg-text {
  font-size: 14px;
  line-height: 1.5;
  color: var(--bs-body-color);
  white-space: pre-wrap;
  word-wrap: break-word;
}

.followup-context { margin: 0 0 4px; font-size: 12px; color: var(--bs-secondary-color); overflow-wrap: anywhere; }
.relay-instruction-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.relay-fold { margin-top: 4px; font-size: 12px; color: var(--bs-secondary-color); }
.relay-fold summary { cursor: pointer; width: fit-content; }
.relay-fold-body {
  margin: 4px 0 0; padding: 6px 8px; max-height: 320px; overflow: auto; white-space: pre-wrap;
  overflow-wrap: anywhere; font-size: 11px; background: var(--bs-tertiary-bg); border-radius: 4px; color: var(--bs-body-color);
}

/* Markdown styling */
.msg-text :deep(*) {
  margin-bottom: 0;
}

.msg-text :deep(p) {
  margin-bottom: 0;
}

.msg-text :deep(p + p) {
  margin-top: 0.5em;
}

.msg-text :deep(pre) {
  background: var(--bs-tertiary-bg);
  padding: 0.75rem;
  border-radius: 6px;
  overflow-x: auto;
  margin: 0.5rem 0;
}

.msg-text :deep(code) {
  background: var(--bs-tertiary-bg);
  padding: 0.15rem 0.35rem;
  border-radius: 3px;
  font-family: 'Courier New', monospace;
  font-size: 0.9em;
}

.msg-text :deep(pre code) {
  background: transparent;
  padding: 0;
}

.msg-text :deep(ul),
.msg-text :deep(ol) {
  padding-left: 1.5rem;
}

.msg-text :deep(blockquote) {
  border-left: 3px solid var(--bs-border-color);
  padding-left: 1rem;
  margin-left: 0;
  color: var(--bs-secondary-color);
}

.msg-text :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 0.5rem 0;
}

.msg-text :deep(table th),
.msg-text :deep(table td) {
  border: 1px solid var(--bs-border-color);
  padding: 0.5rem;
  text-align: left;
}

.msg-text :deep(table th) {
  background-color: var(--table-header-bg);
  font-weight: 600;
}

.msg-text :deep(table tr:nth-child(even)) {
  background: var(--table-stripe-bg);
}

/* Attachment chips */
.msg-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--bs-border-color);
}

/* Tool results */
.tool-result-summary {
  border-radius: 6px;
  padding: 6px 8px;
  margin-bottom: 4px;
  font-size: 12px;
}

.result-error {
  background: var(--tool-error-bg);
  border: 1px solid var(--tool-error-border);
}

.result-success {
  background: var(--tool-success-bg);
  border: 1px solid var(--tool-success-border);
}

/* Copy markdown button */
.msg-bubble {
  position: relative;
}

.copy-markdown-btn {
  position: absolute;
  right: 4px;
  top: 0;
  opacity: 0;
  transition: opacity 0.15s ease;
  background: var(--bs-body-bg);
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  padding: 3px 5px;
  cursor: pointer;
  color: var(--bs-secondary-color);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
}

.copy-markdown-btn:hover {
  background: var(--bs-tertiary-bg);
  color: var(--bs-body-color);
  border-color: var(--bs-border-color);
}

.msg-bubble:hover .copy-markdown-btn {
  opacity: 1;
}

/* Mobile: tighter row padding (16px -> 12px per spec §4.5) */
@media (max-width: 768px) {
  .msg-wrapper {
    padding: 4px 12px;
  }

  .msg-bubble {
    padding: 9px 12px;
    margin: 0 -12px 0 -12px;
  }
}
</style>
