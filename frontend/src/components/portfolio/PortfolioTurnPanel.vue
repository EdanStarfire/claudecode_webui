<template>
  <Teleport to="body">
    <div class="pf-tp-root" :class="[`pf-tp-${mode.effective.value}`, { 'pf-tp-resizing': pw.resizing.value }]" :style="rootStyle" :data-mode="mode.effective.value" data-testid="turn-panel-root">
      <div v-if="mode.modal.value" class="pf-tp-scrim" data-testid="turn-scrim" @pointerdown.self="scrimDown = true" @click.self="onScrimClick" />
      <section
        ref="panelEl"
        class="pf-tp-panel"
        :role="mode.split.value ? 'complementary' : 'dialog'"
        :aria-modal="mode.modal.value ? 'true' : mode.split.value ? null : 'false'"
        :aria-labelledby="titleId"
        :aria-describedby="turnSummary ? summaryId : headlineId"
        :aria-busy="busy ? 'true' : null"
        aria-keyshortcuts="ArrowLeft ArrowRight End Escape"
        tabindex="-1"
        data-testid="turn-panel"
        :data-state="viewState"
        @keydown="onKey"
        @dragenter="onDragOver"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
      >
        <PortfolioTurnHeader
          :name="name"
          :project="projectName"
          :turn="showTurn ? turn : null"
          :latest="entry?.latest || 0"
          :now-ms="now"
          :archived="archivedRun"
          :can-mark-read="ctl.canMarkRead.value"
          :fallback-status="sessionStatus"
          :headline-text="stateHeadline"
          :show-headline="headerShowsHeadline(showTurn ? turn : null)"
          :action-needed="showTurn ? openPromptCount : 0"
          :run-text="archivedRun ? runBadge : runText"
          :open-label="archivedRun ? 'View in archive at this turn' : ''"
          @jump-action="jumpToPrompt"
          :search-available="!!searchBase" :search-open="search.isOpen.value" :search-controls="resultsId" @search="toggleSearch"
          :title-id="titleId"
          :headline-id="headlineId"
          :session-id="ctl.state.sessionId || ''"
          :menu="session && !archivedRun ? actions.panelMenuProps(ctl.state.sessionId) : null"
          :mode-value="session && !archivedRun && !session.system_kind ? session.current_permission_mode || '' : ''"
          :mode-label="session && !archivedRun && !session.system_kind ? permissionModeLabel(session.current_permission_mode) : ''"
          :mode-blocked="session && !archivedRun ? permissionModeBlocked(session) || '' : ''"
          @mode-picker="(el) => actions.openModePicker(ctl.state.sessionId, el)"
          :layout-toggle="layoutToggle"
          @toggle-layout="onToggleLayout"
          :new-turn="ctl.state.notice || null"
          :new-count="ctl.state.notice && ctl.state.number ? ctl.state.notice - ctl.state.number : 0"
          @jump-newest="onJumpNewest"
          @mark-read="ctl.markRead()"
          @open-session="ctl.openSession()"
          @step="ctl.step"
          @close="ctl.close()"
          @jump="ctl.go"
        />
        <div v-if="archivedRun" class="pf-runbar" role="status" data-testid="turn-run-banner">
          <span class="pf-runbar-text"><span aria-hidden="true">▤</span> <b data-testid="turn-run-banner-text">{{ bannerText }}</b> <span class="pf-runbar-ro">read-only</span></span>
          <button type="button" class="pf-btn pf-sm" data-testid="turn-run-back" @click="ctl.backToCurrent()">Back to current run</button>
        </div>
        <PortfolioTurnSearch
          v-if="searchBase && search.isOpen.value" ref="searchRowEl" data-no-step :query="search.query.value" :label="archivedRun ? 'Search this run' : 'Search session'" :results-id="resultsId"
          @close="endSearch()" @submit="resultsRef?.focusFirst()" @update:query="(v) => (search.query.value = v)"
        />
        <PortfolioSearchHitBar
          v-if="hit" data-no-step :index="search.currentIndex.value" :total="search.matches.value.length" :has-more="search.hasMore.value" :query="search.query.value"
          :busy="search.loadingMore.value" :notice="hitNotice" :results-open="resultsOpen" :results-id="resultsId"
          @next="stepHit(1)" @prev="stepHit(-1)" @results="toggleResults" @clear="endSearch()" @open-session="openHitInSession"
        />
        <PortfolioTurnTray
          ref="trayRowEl" v-model:open="trayOpen" :resources="trayCounts.resources" :links="trayCounts.links" :followups="fuCounts" :dialog-id="trayDialogId"
        />
        <div class="pf-tp-bodywrap">
        <PortfolioSearchResults
          v-if="resultsOpen && search.isOpen.value" ref="resultsRef" :id="resultsId" :matches="search.matches.value" :phase="search.phase.value" :error="search.error.value"
          :has-more="search.hasMore.value" :loading-more="search.loadingMore.value" :percent="search.percent.value" :query="search.query.value"
          :current-index="search.currentIndex.value" :turn-of="resultTurn" :turn-data="resultTurnData"
          @select="selectResult" @load-more="search.loadMore()" @retry="search.rerun()"
        />
        <PortfolioTrayDropdown
          v-if="(trayOpen === 'resources' || trayOpen === 'links') && trayEntry && trayCounts.resources + trayCounts.links > 0"
          :key="trayEntryKey + trayOpen" :kind="trayOpen" :entry-key="trayEntryKey" :session-id="ctl.state.sessionId" :archive="trayArchive"
          :turn-resource-ids="turnResourceIds" :focus-token="trayFocusToken" :dialog-id="trayDialogId"
          @close="closeTray(true)" @add="addToChat" @retry="loadTray"
        />
        <PortfolioFollowupsDropdown
          v-if="trayOpen === 'followups' && fuCounts.total > 0"
          :key="`fu${ctl.state.sessionId}`" :session-id="ctl.state.sessionId" :now-ms="now" :live-run="liveRun" :runs="runInfos" :focus-request="fuFocus"
          :dialog-id="trayDialogId" @close="closeTray(true)" @retry="fuStore.load(ctl.state.sessionId)" @open-turn="onFollowupTurn"
        />
        <div ref="bodyEl" class="pf-tp-body" tabindex="-1" role="region" :aria-label="bodyLabel" data-testid="turn-body">
          <div class="pf-sr" role="status" aria-live="polite" data-testid="turn-live">{{ liveText }}</div>
          <div class="pf-sr" role="status" aria-live="polite" data-testid="turn-search-live">{{ searchLive }}</div>
          <div class="pf-sr" role="status" aria-live="polite" data-testid="turn-answer-sent">{{ answeredCount > 0 ? 'Answer sent.' : '' }}</div>
          <div v-if="viewState === 'loading'" class="pf-skel-wrap" aria-busy="true">
            <p class="pf-sr" role="status">Loading turns…</p>
            <div class="pf-skel" style="width: 60%" /><div class="pf-skel" /><div class="pf-skel" /><div class="pf-skel" style="width: 80%" /><div class="pf-skel" style="height: 90px" />
          </div>
          <p v-else-if="viewState === 'empty'" class="pf-empty" data-testid="turn-empty">No turns yet for <b>{{ name }}</b>. A turn appears here once the session has run.</p>
          <div v-else-if="viewState === 'archive_missing'" class="pf-empty" data-testid="turn-archive-missing">
            {{ entry?.error }} <button type="button" class="pf-btn pf-sm" @click="ctl.backToCurrent()">Back to current run</button>
          </div>
          <p v-else-if="viewState === 'unsupported'" class="pf-empty" data-testid="turn-unsupported">History format not supported. Open the session to read it.</p>
          <div v-else-if="viewState === 'error'" data-testid="turn-error">
            <div class="pf-banner" role="alert">Couldn’t load turns for {{ name }}: {{ entry?.error || 'unknown error' }}</div>
            <p><button type="button" class="pf-btn" data-testid="turn-retry" @click="ctl.retry()">Retry</button></p>
          </div>
          <template v-else>
            <div v-if="ctl.state.stopped" class="pf-stopnote" role="status" data-testid="turn-stopped">
              <span aria-hidden="true">■</span> This session was stopped while the panel was open
            </div>
            <PortfolioTurnSince :since="ctl.since.value" :current="ctl.state.number" :has-more="canLoadOlder" @jump="ctl.go" @load-older="loadOlder" />
            <template v-if="showTurn">
              <div v-if="notes.length" class="pf-thins" data-testid="turn-notes">
                <div v-for="n in notes" :key="n.key" class="pf-thin" :data-note="n.key">
                  <span aria-hidden="true">↪</span>
                  <template v-if="n.lead">
                    <PortfolioTurnRef :lead="n.lead" :turn="n.target" @jump="ctl.go" />
                    <span v-if="n.detail" class="pf-thin-detail">{{ n.detail }}</span>
                  </template>
                  <template v-else>
                    {{ n.text }}
                    <button v-if="n.target" type="button" @click="ctl.go(n.target)">Go to turn {{ n.target }}</button>
                  </template>
                </div>
              </div>
              <PortfolioTurnStart :key="`s${hlEpoch}`" :turn="turn" :expand="expandStart" />
              <PortfolioAnsweredQuestions v-for="e in answered.before" :key="e.tool_use_id" :view="viewOf(e)" />
              <PortfolioTurnSummary v-if="turnSummary" :key="`c${turn.number}`" :text="turnSummary.text" :items="turnSummary.changed" :rule="headlineFor(turn)" :text-id="summaryId" />
              <PortfolioTurnMessage :key="`m${hlEpoch}`" :turn="turn" :job="summarizerJob" :now-ms="now" :expand="expandFinal" />
              <PortfolioTurnResources v-if="turn.resources?.length" :resources="turn.resources" :session-id="ctl.state.sessionId" @add="addToChat" />
              <PortfolioTurnLinks v-if="turn.links?.length" :links="turn.links" :session-id="archivedRun ? '' : ctl.state.sessionId" :read-only="archivedRun" />
              <PortfolioTurnFollowups v-if="turnFollowups.length" :items="turnFollowups" :marked-id="markedFollowup" :now-ms="now" @open="openTrayAt" />
              <PortfolioTurnTools v-if="turn.tool_calls?.length" :calls="turn.tool_calls" :total-count="turn.tool_calls_total" :truncated="turn.tool_calls_truncated" :answered="answeredViews" :detail-base="ctl.detailBase.value" :reveal="reveal" @open-session="(id) => ctl.openSession({ msg: id })" />
              <PortfolioAnsweredQuestions v-for="e in answered.after" :key="e.tool_use_id" :view="viewOf(e)" />
              <!-- issue #2544: reading order = question, the agent's latest message, then what it asks of the owner, at the end where it happened -->
              <PortfolioTurnPrompt
                v-for="(p, pi) in prompts" :key="p.requestId || pi" ref="promptEls" :prompt="p" :position="pi" :total="prompts.length"
                :answering="p.kind === 'question' && isAnswerable(p)"
              >
                <template #answer>
                  <PortfolioTurnQuestion
                    v-if="p.kind === 'question'" :prompt="p" :ctl="ctl" :session-state="session?.state" :turn-status="turn.status"
                    :active="activeId === p.requestId"
                  />
                  <PortfolioTurnAnswer
                    v-else-if="p.kind === 'permission'" :prompt="p" :ctl="ctl" :session-state="session?.state" :turn-status="turn.status"
                    :active="activeId === p.requestId" :name="name" @open-session="ctl.openSession()"
                  />
                  <div v-else class="pf-relay-ans" data-testid="turn-relay-answer" data-no-step>
                    <p class="pf-ro-note">This approval is answered in the session.</p>
                    <button type="button" class="pf-btn pf-link" data-testid="turn-answer-in-session" @click="ctl.openSession()">Answer in session</button>
                  </div>
                </template>
              </PortfolioTurnPrompt>
              <!-- issue #2740: the job details close the turn -->
              <SummarizerJob v-if="session?.system_kind" :key="`sj${ctl.state.sessionId}`" :session-id="ctl.state.sessionId" :message-id="startId" turn-view />
            </template>
            <div v-else class="pf-skel-wrap" aria-busy="true" data-testid="turn-loading">
              <p class="pf-sr" role="status">Loading turn…</p>
              <div class="pf-skel" style="width: 60%" /><div class="pf-skel" /><div class="pf-skel" style="height: 90px" />
            </div>
          </template>
          <PortfolioTurnRuns v-if="runsShown" :entry="runList" :now="now" @open="(r) => ctl.openRun(r)" @retry="ctl.loadRuns({ force: true })" />
        </div>
        </div>
        <p v-if="dropActive" class="pf-tp-drop" data-testid="turn-drop" aria-hidden="true">Drop files to attach to the reply</p>
        <PortfolioTurnReply
          v-if="showTurn && ctl.replyVisible.value"
          :name="name"
          :state="ctl.reply.value"
          :expanded="ctl.replyExpanded.value"
          :draft="ctl.draft.value"
          :sending="ctl.state.replySending"
          :error="ctl.state.replyError"
          :pending="ctl.state.pending"
          :queued="ctl.queued.value"
          :waiting="ctl.queuedWaiting.value"
          :attachments="ctl.attachmentState.value"
          @expand="ctl.expandReply()"
          @collapse="ctl.collapseReply()"
          @update:draft="ctl.setDraft"
          @send="ctl.sendReply()"
          @send-later="ctl.sendReply('later')"
          @attach="ctl.attachFiles"
          @remove-attachment="ctl.removeAttachment"
          @open-queue="ctl.openQueue()"
          @dismiss-waiting="ctl.dismissQueuedWait()"
          @open-session="ctl.openSession()"
        />
        <PortfolioTurnResizer />
      </section>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import SummarizerJob from '@/components/summarizer/SummarizerJob.vue'
import { useSummarizerStore } from '@/stores/summarizer'
import { useResourceStore } from '@/stores/resource'
import { useDiffStore } from '@/stores/diff'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { useFocusTrap } from '@/composables/useFocusTrap'
import { ESC_PRIORITY, ESC_PRIORITY_NONMODAL, usePortfolioEscLayer } from '@/composables/usePortfolioEsc'
import { displayStatus } from '@/utils/portfolioStatus'
import { permissionModeBlocked, permissionModeLabel } from '@/utils/portfolioMenus'
import { answerState } from '@/utils/portfolioAnswer'
import { summaryOf } from '@/utils/summaryHeadline'
import { headerShowsHeadline, headlineFor, toMs, turnNotes, turnStatusLabel } from '@/utils/portfolioTurns'
import PortfolioTurnHeader from './PortfolioTurnHeader.vue'
import { usePortfolioStintsStore } from '@/stores/portfolioStints'
import { runHeaderText } from '@/utils/portfolioRuns'
import PortfolioTurnRef from './PortfolioTurnRef.vue'
import PortfolioTurnSince from './PortfolioTurnSince.vue'
import PortfolioTurnTray from './PortfolioTurnTray.vue'
import PortfolioTurnSearch from './PortfolioTurnSearch.vue'
import PortfolioSearchResults from './PortfolioSearchResults.vue'
import PortfolioSearchHitBar from './PortfolioSearchHitBar.vue'
import { useMessageSearch } from '@/composables/useMessageSearch'
import { usePortfolioSearchStore } from '@/stores/portfolioSearch'
import { applyHighlight, clearHighlight } from '@/search/highlightMatch'
import { elsewhereText, fieldOccurrence, hitTarget, parseCursor } from '@/utils/portfolioSearch'
import PortfolioTrayDropdown from './PortfolioTrayDropdown.vue'
import PortfolioFollowupsDropdown from './PortfolioFollowupsDropdown.vue'
import PortfolioTurnFollowups from './PortfolioTurnFollowups.vue'
import { usePortfolioFollowupsStore } from '@/stores/portfolioFollowups'
import { actionsInTurn, resolveTurnLink, trayCounts as followupCounts } from '@/utils/portfolioFollowups'
import { usePortfolioTrayStore, trayKey } from '@/stores/portfolioTray'
import PortfolioTurnStart from './PortfolioTurnStart.vue'
import PortfolioTurnPrompt from './PortfolioTurnPrompt.vue'
import PortfolioTurnAnswer from './PortfolioTurnAnswer.vue'
import PortfolioTurnQuestion from './PortfolioTurnQuestion.vue'
import PortfolioTurnMessage from './PortfolioTurnMessage.vue'
import PortfolioTurnSummary from './PortfolioTurnSummary.vue'
import PortfolioTurnResources from './PortfolioTurnResources.vue'
import PortfolioTurnLinks from './PortfolioTurnLinks.vue'
import PortfolioTurnTools from './PortfolioTurnTools.vue'
import PortfolioAnsweredQuestions from './PortfolioAnsweredQuestions.vue'
import { usePortfolioToolCallsStore } from '@/stores/portfolioToolCalls'
import { fromTurnItem, splitAnswered } from '@/utils/portfolioAnswered'
import PortfolioTurnReply from './PortfolioTurnReply.vue'
import PortfolioTurnResizer from './PortfolioTurnResizer.vue'
import PortfolioTurnRuns from './PortfolioTurnRuns.vue'
import { archivedBanner } from '@/utils/portfolioRuns'
import { usePortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'
import { usePortfolioPanelMode } from '@/composables/usePortfolioPanelMode'

// Issue #2460 (Portfolio P11): the read-only turn panel (fly-in). A pure view over the controller
// (usePortfolioTurnPanel, via the actions provider) and the turns store. Dialog semantics, focus trap,
// backdrop close, arrow stepping. The docked reply bar (#2461 PR-B) is PortfolioTurnReply; answering prompts (PR-A) goes through the prompt's `answer` slot.
const actions = usePortfolioActionsInject()
const ctl = actions.turnPanel
const turnsStore = usePortfolioTurnsStore()
// Issue #2537: the run line comes from the stints store entry (no request); omitted when it is not loaded
const runText = computed(() => runHeaderText(usePortfolioStintsStore().byId.get(ctl.state.sessionId)))
const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const resourceStore = useResourceStore()
const { now } = usePortfolioNow()
const pw = usePortfolioPanelWidth() // issue 2535: the shared, persisted width (`--pf-panel-w`)
const mode = usePortfolioPanelMode() // issue 2538: modal / non-blocking fly-in / split view

const uid = Math.random().toString(36).slice(2, 8)
const titleId = `pf-tp-name-${uid}`
const headlineId = `pf-tp-headline-${uid}`
const summaryId = `pf-tp-summary-${uid}`
const panelEl = ref(null)
const bodyEl = ref(null)
const scrimDown = ref(false)

const entry = ctl.entry
const turn = ctl.turn
const session = computed(() => sessionStore.getSession(ctl.state.sessionId))
// issue #2740: a summarizer turn tells its job's failure and result status in Final message; only the job of this turn counts
const startId = computed(() => turn.value?.starting_message?.message_id || '')
const summarizerJob = computed(() => (session.value?.system_kind ? useSummarizerStore().jobFor(ctl.state.sessionId, startId.value) : null))
const name = computed(() => session.value?.name || ctl.state.name || ctl.state.sessionId || '')
const projectName = computed(() => (session.value?.project_id ? projectStore.getProject(session.value.project_id)?.name || '' : ''))
const sessionStatus = computed(() => displayStatus(session.value))

// Issue #2548: an archived run is read-only: no live actions, a banner, and the "Previous runs" disclosure only on the current run
const archivedRun = computed(() => !!ctl.state.run)
const bannerText = computed(() => archivedBanner(ctl.state.run, now.value))
const runBadge = computed(() => (ctl.state.run?.number != null ? `Run ${ctl.state.run.number} · archived` : 'Archived run'))
const runList = ctl.runList
const runsShown = computed(() => !archivedRun.value && (runList.value?.runs?.length > 0 || runList.value?.status === 'error'))
watch(() => [ctl.state.open, ctl.state.sessionId], ([open, id]) => { if (open && id) ctl.loadRuns() }, { immediate: true })

const viewState = computed(() => {
  const e = entry.value
  if (!e || e.status === 'idle' || e.status === 'loading') return 'loading'
  if (e.status === 'archive_missing') return 'archive_missing'
  if (e.status === 'error') return 'error'
  if (e.status === 'unsupported') return 'unsupported'
  if (e.status === 'gone') return 'loading'
  if (e.latest === 0) return 'empty'
  return 'ready'
})
const showTurn = computed(() => viewState.value === 'ready' && !!turn.value && !ctl.state.turnLoading)
const busy = computed(() => viewState.value === 'loading' || (viewState.value === 'ready' && !showTurn.value))
const stateHeadline = computed(() => ({ loading: 'Loading…', empty: 'No turns yet', error: 'Could not load turns', unsupported: 'History format not supported', archive_missing: 'Archive not found' }[viewState.value] || ''))
const bodyLabel = computed(() => (ctl.state.number ? `Turn ${ctl.state.number} contents` : 'Turn contents'))
const notes = computed(() => (showTurn.value ? turnNotes(turn.value, ctl.previousTurn.value, lookupTurn, ctl.waitingOn.value) : []))
const lookupTurn = (n) => entry.value?.turns.get(n) ?? entry.value?.headlines.get(n) ?? null
const prompts = ctl.shownPrompts
// the one prompt that can be answered now (API order, oldest first); the others are read-only until it is answered
const activeId = computed(() => ctl.activePrompt()?.requestId || null)
const promptEls = ref([])
// issue #2563: tool call details live only while the panel shows the same session; closing or switching drops them
const toolCalls = usePortfolioToolCallsStore()
watch(() => [ctl.state.open, ctl.state.sessionId, ctl.state.run?.archiveId ?? null], () => toolCalls.clear())
onBeforeUnmount(() => toolCalls.clear())
// issue #2568: answered questions (persisted + optimistic) in reading order; one builder, so both render identically
const viewOf = (e) => fromTurnItem(e)
// Issue #2739: the turn's summary block (headline + changes), only on a finished turn (never on an archived run); it is also the panel's description
const turnSummary = computed(() => (showTurn.value && turn.value?.status === 'done' && !archivedRun.value ? summaryOf(turn.value.headline) : null))
const answered = computed(() => splitAnswered(ctl.answeredEntries.value, turn.value?.final_message?.timestamp))
const answeredViews = computed(() => Object.fromEntries(ctl.answeredEntries.value.filter((e) => e.tool_use_id).map((e) => [e.tool_use_id, fromTurnItem(e)])))
const isAnswerable = (p) => answerState(p, { sessionState: session.value?.state, turnStatus: turn.value?.status }) === 'actionable' && ctl.answers[p.requestId]?.phase !== 'gone' && ctl.answers[p.requestId]?.phase !== 'stopped' && activeId.value === p.requestId
// focus goes to the Waiting-on-you heading when a prompt appears or the next one takes over (never onto an Allow button)
watch(activeId, (id, prev) => {
  if (!id || id === prev) return
  nextTick(() => {
    const idx = prompts.value.findIndex((p) => p.requestId === id)
    if (panelEl.value?.contains(document.activeElement) || document.activeElement === document.body) promptEls.value?.[idx]?.focusHeading?.()
  })
})
// after the last prompt is answered the panel stays open: focus moves to that (now answered) prompt block, never lost to the page
const answeredCount = computed(() => Object.values(ctl.answers).filter((a) => a?.phase === 'answered').length)
watch(answeredCount, (n, prev) => {
  if (n <= prev) return
  nextTick(() => {
    if (activeId.value) return
    if (!(panelEl.value?.contains(document.activeElement) || document.activeElement === document.body)) return
    const heads = bodyEl.value?.querySelectorAll('[data-testid="turn-answered-heading"]')
    const last = heads?.[heads.length - 1]
    if (last) last.focus({ preventScroll: false })
    else panelEl.value?.focus?.()
  })
})
// Issue #2544: the "Action needed" pill. Counts the prompts of the viewed (waiting) turn that still need the owner; activating it
// scrolls the first of them into view (only when it is not fully visible already) and focuses its heading, never an Allow button.
const openPromptCount = computed(() => (ctl.waiting.value ? prompts.value.filter((p) => !['answered', 'gone', 'stopped'].includes(ctl.answers[p.requestId]?.phase)).length : 0))
function jumpToPrompt() {
  const idx = prompts.value.findIndex((p) => !['answered', 'gone', 'stopped'].includes(ctl.answers[p.requestId]?.phase))
  const comp = promptEls.value?.[idx < 0 ? 0 : idx]
  const el = comp?.$el
  const body = bodyEl.value
  if (el && body) {
    const e = el.getBoundingClientRect()
    const b = body.getBoundingClientRect()
    if (e.top < b.top || e.bottom > b.bottom) body.scrollTop += e.top - b.top - 8 // block start, a little air above
  }
  comp?.focusHeading?.({ scroll: false })
}
const liveText = computed(() => {
  if (!showTurn.value) return ''
  const t = turn.value
  return `${name.value}: turn ${t.number} of ${entry.value.latest}, ${turnStatusLabel(t)}. ${headlineFor(t)}`
})

// older unread headlines: load automatically up to three pages, then offer a button
const oldestUnread = computed(() => {
  const hs = [...(entry.value?.headlines.values() ?? [])]
  if (hs.length === 0) return false
  const oldest = hs.reduce((a, b) => (b.number < a.number ? b : a))
  const end = toMs(oldest.ended_at)
  return oldest.number > 1 && (end === null ? false : end > ctl.state.lookedAt)
})
// an archived run has no unread: older turns load on request only
const canLoadOlder = computed(() => !!entry.value?.hasMoreBefore && (archivedRun.value || oldestUnread.value))
let autoPages = 0
watch([canLoadOlder, () => entry.value?.moreLoading], () => {
  if (canLoadOlder.value && !archivedRun.value && !entry.value.moreLoading && autoPages < 3) { autoPages++; loadOlder() }
}, { immediate: true })
watch(() => ctl.state.sessionId, () => { autoPages = 0 })
const loadOlder = () => turnsStore.loadOlderHeadlines(ctl.state.run?.key ?? ctl.state.sessionId)

function addToChat(r) {
  const sid = ctl.state.sessionId
  const label = r.original_name || r.title || 'resource'
  // issue 2532 (AC7): the same per-session list the reply bar and the session's message box show
  const res = ctl.attachResource(r)
  if (res === 'duplicate') {
    actions.toasts?.push({ kind: 'info', text: `${label} is already attached to ${name.value}` })
    return
  }
  if (res !== 'added') return
  const where = showTurn.value && ctl.replyVisible.value && ctl.reply.value.enabled ? 'It is attached to the reply box and the session\'s message box.' : 'It is in the message box when you open the session.'
  actions.toasts?.push({ kind: 'success', text: `Added ${label} to ${name.value}. ${where}` })
}

// issue 2532 (AC1): files dropped anywhere on the panel attach to the reply (only while the reply bar can take them)
const dropActive = ref(false)
const canDrop = (e) => showTurn.value && ctl.replyVisible.value && ctl.reply.value.enabled && Array.from(e.dataTransfer?.types || []).includes('Files')
function onDragOver(e) { if (!canDrop(e)) return; e.preventDefault(); dropActive.value = true }
function onDragLeave(e) { if (!panelEl.value?.contains(e.relatedTarget)) dropActive.value = false }
function onDrop(e) {
  dropActive.value = false
  if (!canDrop(e)) return
  e.preventDefault()
  ctl.attachFiles(Array.from(e.dataTransfer.files || []))
}

// issue #2585: Shift+click on Next / End goes to the newest turn; keep focus inside the panel (the button may become disabled)
function onJumpNewest() {
  if (entry.value?.latest) ctl.go(entry.value.latest)
  nextTick(() => { const a = document.activeElement; if (!panelEl.value?.contains(a) || a.disabled) panelEl.value?.focus?.() })
}
function onScrimClick() {
  const was = scrimDown.value
  scrimDown.value = false
  if (was) ctl.close()
}
function onKey(e) {
  if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'End') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
  if (!showTurn.value || e.target.closest?.('input,textarea,select,[contenteditable],[data-no-step],summary')) return
  if (e.key === 'End' && !(ctl.state.number < (entry.value?.latest || 0))) return // on the latest turn End keeps scrolling the body
  e.preventDefault()
  if (e.key === 'End') onJumpNewest()
  else ctl.step(e.key === 'ArrowLeft' ? -1 : 1)
}
watch(() => ctl.state.number, () => nextTick(() => { if (bodyEl.value) bodyEl.value.scrollTop = 0 }))

// Issue #2486: the full-view resource viewer (teleported to body, z-index 9999) sits above the panel: Esc
// closes it first, and the panel's focus trap steps aside while it is open.
usePortfolioEscLayer({ id: 'resourceViewer', priority: ESC_PRIORITY.resourceViewer, isOpen: () => resourceStore.fullViewOpen, close: () => resourceStore.closeFullView() })
// Issue #2593: the resource / link tray. Data = the tray store entry of the viewed session (or archived run), reloaded when the panel
// opens or the session / run changes and cleared when it closes; the dropdown lives in the body wrapper (never over header or reply bar).
const trayStore = usePortfolioTrayStore()
const trayRowEl = ref(null)
const trayOpen = ref(null)
const trayFocusToken = ref(0)
const trayDialogId = `pf-tray-${Math.random().toString(36).slice(2, 8)}`
const trayArchive = computed(() => (archivedRun.value && ctl.state.run?.archiveId && session.value?.project_id ? { projectId: session.value.project_id, archiveId: ctl.state.run.archiveId } : null))
const trayEntryKey = computed(() => (ctl.state.sessionId ? trayKey(ctl.state.sessionId, trayArchive.value) : ''))
const trayEntry = computed(() => (trayEntryKey.value ? trayStore.entryOf(trayEntryKey.value) : null))
const trayCounts = computed(() => {
  const e = trayEntry.value
  if (!e || e.status !== 'ready') return { resources: 0, links: 0 }
  return { resources: e.hasMore ? e.total : e.groups.length, links: archivedRun.value ? 0 : e.links.length }
})
const turnResourceIds = computed(() => new Set((turn.value?.resources || []).map((r) => r.resource_id)))
// a turn with nothing of its own says so and offers the tray (a live session only: archived turns carry no resources)
const loadTray = () => (ctl.state.sessionId ? trayStore.load(ctl.state.sessionId, trayArchive.value) : null)
let loadedTrayKey = '' // the controller already cleared its session by the time the panel unmounts, so remember it here
watch(trayEntryKey, (key) => {
  if (loadedTrayKey) trayStore.clear(loadedTrayKey)
  loadedTrayKey = key
  trayOpen.value = null
  if (key) loadTray()
}, { immediate: true })
onBeforeUnmount(() => { if (loadedTrayKey) trayStore.clear(loadedTrayKey) })
function closeTray(focusBack = false) {
  const kind = trayOpen.value
  trayOpen.value = null
  if (focusBack && kind) nextTick(() => trayRowEl.value?.focusButton(kind))
}
// a row-menu request (also while the panel is already open): open the tray with the filter focused, once the list is known
watch(() => ctl.state.trayRequest?.token, () => {
  const req = ctl.state.trayRequest
  if (!req) return
  if (req.kind === 'followups') { nextTick(() => applyFollowupRequest(req.followup)); return }
  const apply = () => {
    const c = trayCounts.value
    if (c.resources + c.links === 0) return false
    trayOpen.value = req.kind === 'links' && c.links ? 'links' : c.resources ? 'resources' : 'links'
    if (req.focusFilter) trayFocusToken.value++
    return true
  }
  if (!apply()) { const stop = watch(trayCounts, () => { if (apply()) stop() }); setTimeout(stop, 5000) }
}, { immediate: true })

// Issue #2674: the follow-ups button, tray and per-turn list. Data = the portfolioFollowups entry of the viewed session (all runs; one
// bounded read, reloaded by `followup_updated`). A turn link closes the tray and opens that turn (the current run, or an earlier run's
// archive); `marked` names the follow-up it came from and shows in that turn's list until the panel moves to another turn.
const fuStore = usePortfolioFollowupsStore()
const fuRows = computed(() => (ctl.state.sessionId ? fuStore.entryOf(ctl.state.sessionId)?.rows || [] : []))
const fuCounts = computed(() => followupCounts(fuRows.value))
const liveRun = computed(() => (runList.value?.status === 'ready' ? runList.value.run : null))
const runInfos = computed(() => runList.value?.runs || [])
const viewedRun = computed(() => (archivedRun.value ? ctl.state.run?.number ?? null : liveRun.value))
const turnFollowups = computed(() => (showTurn.value ? actionsInTurn(fuRows.value, viewedRun.value, ctl.state.number) : []))
const fuFocus = ref(null)
const marked = ref(null) // {id, run, turn}
const markedFollowup = computed(() => (marked.value && marked.value.run === viewedRun.value && marked.value.turn === ctl.state.number ? marked.value.id : null))
let loadedFollowupsId = ''
watch(() => ctl.state.sessionId, (id) => {
  if (loadedFollowupsId) fuStore.clear(loadedFollowupsId)
  loadedFollowupsId = id || ''
  marked.value = null
  if (id) fuStore.load(id)
}, { immediate: true })
onBeforeUnmount(() => { if (loadedFollowupsId) fuStore.clear(loadedFollowupsId) })
watch([viewedRun, () => ctl.state.number], () => {
  if (marked.value && viewedRun.value != null && ctl.state.number != null && !markedFollowup.value) marked.value = null
})
watch([markedFollowup, showTurn], ([id, shown]) => {
  if (id && shown) nextTick(() => bodyEl.value?.querySelector('[data-testid="turn-followups"] [data-followup-id].pf-tfu-marked')?.scrollIntoView?.({ block: 'nearest' }))
})
watch(trayOpen, (o) => { if (o === 'followups' && ctl.state.sessionId) fuStore.load(ctl.state.sessionId) })
function openTrayAt(id) {
  fuFocus.value = { id, token: (fuFocus.value?.token || 0) + 1 }
  trayOpen.value = 'followups'
}
function onFollowupTurn({ action, link }) {
  marked.value = { id: action.followupId, run: link.run, turn: link.turn }
  closeTray(false)
  ctl.openTurnAt({ turn: link.turn, archive: link.archive })
  nextTick(() => bodyEl.value?.focus({ preventScroll: true }))
}
// Issue #2675: the Follow-ups page opens a session at one follow-up ({id, startTs, endTs}, epoch seconds): the tray opens at that item and the
// panel goes to the latest turn with an action of it in the period (else its latest action with a turn), from data already loaded here.
function applyFollowupRequest(f) {
  if (!f?.id) return
  const apply = () => {
    const row = fuRows.value.find((r) => r.id === f.id)
    const runs = runList.value?.status
    if (!row || (runs !== 'ready' && runs !== 'error')) return false
    const linkOf = (a) => (a.turn ? resolveTurnLink(a, liveRun.value, runInfos.value) : null)
    const latest = (list) => list.filter(linkOf).sort((a, b) => b.at - a.at)[0] || null
    const lo = (f.startTs ?? 0) * 1000
    const hi = (f.endTs ?? Infinity) * 1000
    const action = latest(row.actions.filter((a) => a.at >= lo && a.at < hi)) || latest(row.actions)
    const link = action ? linkOf(action) : null
    if (link) {
      marked.value = { id: f.id, run: link.run, turn: link.turn }
      if (link.kind === 'run') {
        const stop = watch(trayEntryKey, () => { stop(); nextTick(() => openTrayAt(f.id)) })
        setTimeout(stop, 5000)
      }
      ctl.openTurnAt({ turn: link.turn, archive: link.archive })
    }
    if (!link || link.kind !== 'run') nextTick(() => openTrayAt(f.id))
    return true
  }
  if (!apply()) { const stop = watch([fuRows, runList], () => { if (apply()) stop() }); setTimeout(stop, 5000) }
}
usePortfolioEscLayer({ id: 'resourceTray', priority: ESC_PRIORITY.resourceTray, isOpen: () => !!trayOpen.value, close: () => closeTray(true) })

// Issue #2618: search over the viewed session (or archived run). The server search is the composable's `serverOnly` mode; a hit is
// placed in a turn through the cached history index (the last turn whose first-record offset is <= the hit's), the panel moves
// there (`ctl.go`) and highlights what it shows: the opening message, the final message or a tool call row / detail. A hit in
// anything else (intermediate message, thinking, a call beyond the list cap) says so and offers the session at that match.
const INDEX_MAX_AGE_MS = 30000
const HIGHLIGHT_WAIT_MS = 5000
const searchStore = usePortfolioSearchStore()
const searchBase = computed(() => {
  const id = ctl.state.sessionId
  if (!id) return ''
  if (!archivedRun.value) return `/api/sessions/${encodeURIComponent(id)}`
  const pid = session.value?.project_id
  return pid && ctl.state.run?.archiveId ? `/api/projects/${encodeURIComponent(pid)}/archives/${encodeURIComponent(id)}/${encodeURIComponent(ctl.state.run.archiveId)}` : ''
})
const indexKey = computed(() => ctl.state.run?.key ?? ctl.state.sessionId ?? '')
const search = useMessageSearch(computed(() => ctl.state.sessionId), { serverOnly: true, searchUrl: () => (searchBase.value ? `${searchBase.value}/search` : '') })
const resultsId = `pf-sr-${uid}`
const searchRowEl = ref(null)
const resultsRef = ref(null)
const resultsOpen = ref(false)
const hit = shallowRef(null) // {match, number, occurrence, target, visible}
const hlEpoch = ref(0) // bumped to re-mount the message blocks when a refresh replaced text a highlight had split
const expandStart = ref(0)
const expandFinal = ref(0)
const reveal = ref(null)
let hitSeq = 0
let hlObserver = null
let hlTimer = null
let hlDeadlineTimer = null
let hlDeadline = 0
let hlApplied = false

const ensureIndex = (maxAgeMs = Infinity) => (searchBase.value ? searchStore.ensure(indexKey.value, `${searchBase.value}/history_index`, { historyId: search.historyId.value, maxAgeMs }) : Promise.resolve(null))
const offsetOf = (m) => parseCursor(m?.cursor)
const resultTurn = (m) => searchStore.turnOf(indexKey.value, offsetOf(m))
const resultTurnData = (m) => {
  const n = resultTurn(m)
  return n && entry.value?.turns.get(n) ? entry.value.turns.get(n) : null
}
const hitNotice = computed(() => {
  const h = hit.value
  if (!h) return ''
  if (h.number == null) return 'This result could not be placed in a turn.'
  if (h.target?.kind === 'elsewhere') return h.atStart ? 'This match is before the first turn, which the panel does not show.' : elsewhereText(h.match)
  if (h.target && h.visible === false) return 'This match is not visible here (the panel shows a shortened copy).'
  return ''
})
const searchLive = computed(() => {
  const h = hit.value
  if (!h || h.number == null) return ''
  return `Turn ${h.number}, result ${search.currentIndex.value + 1} of ${search.matches.value.length}${search.hasMore.value ? '+' : ''}.`
})

function stopHighlight() {
  hlObserver?.disconnect(); hlObserver = null
  clearTimeout(hlTimer); hlTimer = null
  clearTimeout(hlDeadlineTimer); hlDeadlineTimer = null
  hlApplied = false
  if (bodyEl.value) clearHighlight(bodyEl.value)
}
function hitContainer(h) {
  const root = bodyEl.value
  const t = h.target
  if (!root || !t) return null
  if (t.kind === 'start') return root.querySelector('[data-testid="turn-start-body"]')
  if (t.kind === 'final') return root.querySelector('[data-testid="turn-markdown"], [data-testid="turn-latest-text"]')
  if (t.kind !== 'tool') return null
  const detail = root.querySelector(`[id="pf-td-${t.toolUseId}"]`)
  if (!detail) return null
  return h.match.field === 'tool_result' ? detail.querySelector('section[aria-label="Result"]') : detail.querySelector('.td-sec:not([aria-label="Result"])')
}
function attemptHighlight() {
  hlTimer = null
  const h = hit.value
  if (!h?.target || h.target.kind === 'elsewhere' || !bodyEl.value) return
  if (bodyEl.value.querySelector('mark.message-search-highlight')) return
  const done = (ok) => {
    if (ok) { hlApplied = true; if (h.visible !== true) hit.value = { ...h, visible: true } } else if (!hlApplied && Date.now() > hlDeadline && h.visible !== false) hit.value = { ...h, visible: false }
  }
  if (h.target.kind === 'tool' && h.match.field === 'tool_name') { done(!!bodyEl.value.querySelector(`[id="pf-row-${h.target.toolUseId}"]`)); return }
  const c = hitContainer(h)
  let ok = false
  if (c) {
    ok = applyHighlight(c, search.query.value, h.occurrence, { scroll: false })
    if (ok) bodyEl.value.querySelector('mark.message-search-highlight')?.scrollIntoView?.({ block: 'center', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth' })
  }
  done(ok)
}
function scheduleHighlight() {
  clearTimeout(hlTimer)
  hlTimer = setTimeout(attemptHighlight, 60)
}
function startHighlight() {
  stopHighlight()
  hlDeadline = Date.now() + HIGHLIGHT_WAIT_MS
  if (bodyEl.value && typeof MutationObserver !== 'undefined') {
    hlObserver = new MutationObserver(scheduleHighlight)
    hlObserver.observe(bodyEl.value, { childList: true, subtree: true, characterData: true })
  }
  scheduleHighlight()
  hlDeadlineTimer = setTimeout(() => { if (!hlApplied) attemptHighlight() }, HIGHLIGHT_WAIT_MS + 50)
}

// the hit's turn is shown: decide what the panel can show of it and reveal it
watch([hit, () => turn.value, showTurn], () => {
  const h = hit.value
  if (!h || h.target || h.number == null || !showTurn.value || turn.value?.number !== h.number) return
  const target = hitTarget(h.match, turn.value)
  hit.value = { ...h, target }
  if (target.kind === 'elsewhere') return
  if (target.kind === 'start') expandStart.value++
  else if (target.kind === 'final') expandFinal.value++
  else reveal.value = { toolUseId: target.toolUseId, field: h.match.field, token: (reveal.value?.token || 0) + 1 }
  nextTick(startHighlight)
}, { flush: 'post' })
// a refresh that replaced the turn's text while a highlight is on it: re-mount the blocks (a split text node would not patch), then re-apply
watch(() => turn.value, () => {
  if (hit.value?.target && hlApplied) { hlApplied = false; clearHighlight(bodyEl.value); hlEpoch.value++; hlDeadline = Date.now() + HIGHLIGHT_WAIT_MS; scheduleHighlight() }
})

async function selectResult(i) {
  const m = search.matches.value[i]
  if (!m) return
  search.currentIndex.value = i
  resultsOpen.value = false
  const seq = ++hitSeq
  stopHighlight()
  expandStart.value = 0; expandFinal.value = 0; reveal.value = null
  const idx = await ensureIndex(INDEX_MAX_AGE_MS)
  if (seq !== hitSeq) return
  const n = idx?.status === 'ready' ? searchStore.turnOf(indexKey.value, offsetOf(m)) : null
  const base = { match: m, occurrence: fieldOccurrence(m, search.matches.value), target: null, visible: null, atStart: n === 0 }
  if (n == null) hit.value = { ...base, number: null }
  else {
    hit.value = { ...base, number: n === 0 ? 1 : n, ...(n === 0 ? { target: { kind: 'elsewhere', toolUseId: null } } : {}) }
    ctl.go(hit.value.number)
  }
  nextTick(() => bodyEl.value?.focus?.({ preventScroll: true }))
}
async function stepHit(dir) {
  if (dir > 0) await search.next()
  else search.prev()
  await selectResult(search.currentIndex.value)
}
function openSearch() {
  search.open()
  nextTick(() => searchRowEl.value?.focusInput())
}
// the header icon opens the bar (or returns to its input); the ⋯ menu entry asks through the controller
function toggleSearch() {
  if (search.isOpen.value) searchRowEl.value?.focusInput()
  else openSearch()
}
watch(() => ctl.state.searchRequest?.token, () => { if (ctl.state.searchRequest && searchBase.value) toggleSearch() })
function toggleResults() {
  resultsOpen.value = !resultsOpen.value
  if (resultsOpen.value) nextTick(() => resultsRef.value?.focusFirst())
}
function endSearch() {
  hitSeq++
  hit.value = null
  resultsOpen.value = false
  expandStart.value = 0; expandFinal.value = 0; reveal.value = null
  stopHighlight()
  const wasOpen = search.isOpen.value
  search.close()
  if (wasOpen) nextTick(() => panelEl.value?.querySelector('[data-testid="turn-search-open"]')?.focus())
}
function openHitInSession() {
  const m = hit.value?.match
  if (m) ctl.openSession({ msg: m.toolId || m.messageId })
}
// typing a query opens the list; a new query ends the active hit (its highlight belongs to the old one)
watch(() => search.query.value, (q, prev) => {
  const on = q.trim().length >= 2
  resultsOpen.value = on
  if (on) trayOpen.value = null
  if (hit.value && q.trim() !== (prev || '').trim()) { hitSeq++; hit.value = null; reveal.value = null; stopHighlight() }
})
watch(() => [search.matches.value.length, search.historyId.value], () => { if (search.matches.value.length) ensureIndex(INDEX_MAX_AGE_MS) })
watch(trayOpen, (o) => { if (o) resultsOpen.value = false })
// another run of the same session keeps the query and searches the new run; another session or a closed panel ends the search
watch(() => ctl.state.run?.archiveId ?? null, () => {
  hitSeq++; hit.value = null; reveal.value = null; stopHighlight()
  if (search.query.value.trim().length >= 2) { resultsOpen.value = true; search.rerun() }
})
watch(() => [ctl.state.open, ctl.state.sessionId], () => { endSearch(); searchStore.clear() })
onBeforeUnmount(() => { stopHighlight(); searchStore.clear() })
usePortfolioEscLayer({
  id: 'turnSearch',
  get priority() { return mode.modal.value ? ESC_PRIORITY.turnSearch : ESC_PRIORITY_NONMODAL.turnSearch },
  isOpen: () => resultsOpen.value || !!hit.value || search.isOpen.value,
  close: () => {
    if (resultsOpen.value) { resultsOpen.value = false; if (search.isOpen.value) searchRowEl.value?.focusInput() } else endSearch()
  },
})

// Issue #2593: the version diff popup (same app-wide DiffFullView) closes before the viewer it may have been opened from.
const diffStore = useDiffStore()
const diffOpen = () => diffStore.fullViewOpen && String(diffStore.fullViewRef || '').startsWith('resource-diff:')
usePortfolioEscLayer({ id: 'resourceDiff', priority: ESC_PRIORITY.resourceDiff, isOpen: diffOpen, close: () => diffStore.closeFullView() })

// Issue #2538: only the modal panel (below 1100 px / phones) traps focus and makes the page inert; the non-blocking fly-in and the
// split view keep the timeline live. Focus still moves into the panel on open and returns to the opener row (the row last clicked,
// `ctl.getOpener()` follows an in-place session switch) on close.
useFocusTrap({
  paused: () => resourceStore.fullViewOpen || diffOpen(),
  modal: () => mode.modal.value,
  container: panelEl,
  opener: () => ctl.getOpener(),
  fallback: () => ctl.fallbackRow(),
  initialFocus: () => panelEl.value?.querySelector('[data-testid="turn-close"]'),
  inertRoot: () => document.querySelector(ctl.rootSelector),
})

// Issue #2538: the split view docks over the measured box of the page (below the app header, above the viewport bottom).
const dock = ref({ top: 0, bottom: 0 })
function measureDock() {
  const v = document.querySelector(ctl.rootSelector)
  if (!v) return
  const r = v.getBoundingClientRect()
  dock.value = { top: Math.round(r.top), bottom: Math.max(0, Math.round(window.innerHeight - r.bottom)) }
}
const rootStyle = computed(() => ({
  ...pw.panelStyle.value,
  ...(mode.split.value ? { '--pf-split-top': `${dock.value.top}px`, '--pf-split-bottom': `${dock.value.bottom}px` } : {}),
}))
let dockRo = null
onMounted(() => {
  measureDock()
  window.addEventListener('resize', measureDock)
  const v = document.querySelector(ctl.rootSelector)
  if (v && typeof ResizeObserver !== 'undefined') { dockRo = new ResizeObserver(measureDock); dockRo.observe(v) }
})
onBeforeUnmount(() => { window.removeEventListener('resize', measureDock); dockRo?.disconnect() })
watch(() => mode.split.value, () => nextTick(measureDock))

// the header toggle between the fly-in and the split view (hidden on phones, disabled with the reason below 1100 px)
const layoutToggle = computed(() => ({ show: mode.showToggle.value, pressed: mode.split.value, disabled: !mode.desktop.value, reason: mode.toggleReason.value }))
const onToggleLayout = () => mode.toggle()
</script>

<style scoped>
.pf-tp-root { position: fixed; inset: 0; z-index: 1040; /* above the app header (100), below Bootstrap modals (1055) */  color: var(--pf-text); font-size: 14px; line-height: 1.45; }
.pf-tp-resizing { user-select: none; cursor: col-resize; }
/* issue #2538: no backdrop on a desktop viewport, the page behind stays live: only the panel takes pointer events */
.pf-tp-flyin, .pf-tp-split { pointer-events: none; }
.pf-tp-flyin .pf-tp-panel, .pf-tp-split .pf-tp-panel { pointer-events: auto; }
/* split view: docked beside the timeline (the page leaves the room through padding-right), no overlay shadow, no slide */
.pf-tp-split { inset: auto; top: var(--pf-split-top, 0); bottom: var(--pf-split-bottom, 0); right: 0; width: var(--pf-panel-w, 760px); }
.pf-tp-split .pf-tp-panel { width: 100%; box-shadow: none; animation: none; }
.pf-tp-scrim { position: absolute; inset: 0; background: color-mix(in srgb, var(--pf-text) 45%, transparent); }
.pf-tp-panel {
  position: absolute; top: 0; right: 0; bottom: 0; width: var(--pf-panel-w, min(760px, 100vw)); z-index: 1;
  display: flex; flex-direction: column; background: var(--pf-card); border-left: 1px solid var(--pf-line);
  box-shadow: -8px 0 30px color-mix(in srgb, var(--pf-text) 30%, transparent); outline: 0;
  animation: pf-tp-in 160ms ease-out;
}
@keyframes pf-tp-in { from { transform: translateX(100%); } to { transform: none; } }
@media (prefers-reduced-motion: reduce) { .pf-tp-panel { animation: none; } }
.pf-tp-bodywrap { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.pf-tp-body { flex: 1; min-height: 0; overflow: auto; padding: 10px 14px 16px; display: flex; flex-direction: column; gap: 14px; overscroll-behavior: contain; }
.pf-tp-body:focus { outline: 0; }
.pf-runbar { flex: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; padding: 7px 14px; border-bottom: 1px solid var(--pf-line); background: color-mix(in srgb, var(--pf-run-past) 70%, var(--pf-card)); border-left: 4px solid var(--pf-run-tick); }
.pf-runbar-text { min-width: 0; }
.pf-runbar-ro { margin-left: 6px; white-space: nowrap; display: inline-block; font-size: 11px; border: 1px solid var(--pf-run-tick); border-radius: 9px; padding: 0 7px; color: var(--pf-muted); }
@media (pointer: coarse) { .pf-runbar .pf-btn { min-height: 44px; } }
.pf-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.pf-empty { padding: 8px 10px; border: 1px dashed var(--pf-line); border-radius: 6px; color: var(--pf-muted); background: var(--pf-panel); margin: 0; }
.pf-banner { padding: 8px 12px; border: 2px solid var(--pf-st-error); border-radius: 8px; background: color-mix(in srgb, var(--pf-st-error) 10%, var(--pf-card)); }
.pf-banner::before { content: '! '; font-weight: 700; color: var(--pf-st-error); }
.pf-btn { min-height: 34px; padding: 0 14px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; cursor: pointer; }
.pf-btn.pf-sm { min-height: 32px; padding: 0 10px; font-size: 12.5px; }
.pf-btn:hover { background: var(--pf-accent-soft); }
.pf-btn.pf-link { min-height: 44px; border-color: var(--pf-accent); color: var(--pf-accent); font-weight: 600; }
.pf-relay-ans { margin-top: 10px; }
.pf-ro-note { margin: 6px 0; font-size: 12.5px; color: var(--pf-muted); }
.pf-stopnote { padding: 7px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-panel); color: var(--pf-text); font-size: 13px; }
.pf-stopnote span { color: var(--pf-st-stopped); margin-right: 4px; }
.pf-thins { display: flex; flex-direction: column; gap: 4px; margin-top: -6px; }
.pf-thin { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; min-height: 28px; padding: 2px 8px; border-left: 3px solid var(--pf-line); font-size: 12.5px; color: var(--pf-muted); }
.pf-thin button { background: transparent; border: 0; padding: 0 2px; min-height: 28px; color: var(--pf-accent); text-decoration: underline; font-size: 12.5px; cursor: pointer; }
.pf-skel { height: 14px; border-radius: 4px; margin: 8px 0; background: linear-gradient(90deg, var(--pf-panel), var(--pf-line), var(--pf-panel)); background-size: 200% 100%; }
@media (prefers-reduced-motion: no-preference) { .pf-skel { animation: pf-sk 1.4s linear infinite; } @keyframes pf-sk { to { background-position: -200% 0; } } }
:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
@media (max-width: 599.98px) { .pf-tp-body { padding: 8px 10px 14px; } }
.pf-tp-drop { position: absolute; inset: 0; z-index: 5; margin: 0; display: flex; align-items: center; justify-content: center; pointer-events: none; border: 2px dashed var(--pf-accent); background: color-mix(in srgb, var(--pf-card) 82%, transparent); color: var(--pf-accent); font-weight: 600; }
</style>
