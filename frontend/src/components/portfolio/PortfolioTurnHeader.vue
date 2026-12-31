<template>
  <header class="pf-tp-head" :class="`pf-hs-${accent}`" :title="accentLabel" data-testid="turn-header" :data-session-state="accent">
    <div class="pf-tp-r1">
      <span class="pf-sr" data-testid="turn-session-state">{{ accentLabel }}</span>
      <h2 :id="titleId" class="pf-tp-name" data-testid="turn-name">{{ name }}</h2>
      <span v-if="project" class="pf-tp-proj pf-hide-sm">{{ project }}</span>
      <span class="pf-sr" role="status" aria-live="polite" data-testid="turn-new-live">{{ newerText }}</span>
      <span class="pf-sr" role="status" aria-live="polite" data-testid="turn-action-live">{{ actionNeeded > 0 ? 'Action needed: this turn is waiting on you' : '' }}</span>
      <div class="pf-tp-tools" role="group" aria-label="Turn actions">
        <button v-if="canMarkRead" type="button" class="pf-ib" data-testid="turn-mark-read" aria-label="Mark read" title="Mark as read" @click="$emit('mark-read')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>
        </button>
        <button type="button" class="pf-ib" data-testid="turn-open-session" :aria-label="openLabel || OPEN_SESSION_LABEL" :title="openLabel || OPEN_SESSION_LABEL" @click="$emit('open-session')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg>
        </button>
        <button
          v-if="searchAvailable" type="button" class="pf-ib" :class="{ 'pf-on': searchOpen }" data-testid="turn-search-open" aria-label="Search session" title="Search session"
          :aria-expanded="searchOpen ? 'true' : 'false'" :aria-controls="searchControls" @click="$emit('search')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l5 5" /></svg>
        </button>
        <PortfolioMenuButton
          v-if="menu"
          ref="menuBtn"
          :menu-id="`p:${sessionId}`"
          :label="`Session actions for ${name}`"
          :get-items="menu.getItems"
          :on-select="menu.onSelect"
          layer="panel"
          data-testid="turn-menu"
        />
        <button
          v-if="layoutToggle?.show"
          type="button"
          class="pf-ib pf-layout"
          :class="{ 'pf-on': layoutToggle.pressed }"
          data-testid="turn-layout-toggle"
          aria-label="Split view"
          :aria-pressed="layoutToggle.pressed ? 'true' : 'false'"
          :aria-disabled="layoutToggle.disabled ? 'true' : null"
          :aria-describedby="layoutToggle.disabled ? reasonId : null"
          :title="layoutToggle.disabled ? layoutToggle.reason : layoutToggle.pressed ? 'Split view is on: the panel is docked beside the timeline. Click for the fly-in.' : 'Split view: dock the panel beside the timeline'"
          @click="!layoutToggle.disabled && $emit('toggle-layout')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="1.5" /><path d="M14.5 5v14" /><path v-if="layoutToggle.pressed" d="M16.5 9h2M16.5 12h2M16.5 15h2" /></svg>
        </button>
        <span v-if="layoutToggle?.show && layoutToggle.disabled" :id="reasonId" class="pf-sr">{{ layoutToggle.reason }}</span>
        <span class="pf-vsep" aria-hidden="true" />
        <button type="button" class="pf-ib" data-testid="turn-older" aria-label="Previous turn (older)" title="Older turn (←)" aria-keyshortcuts="ArrowLeft" :disabled="!turn || turn.number <= 1" @click="$emit('step', -1)">‹</button>
        <button
          type="button"
          class="pf-ib pf-next"
          :class="{ 'pf-attn': attn }"
          :data-attention="attn ? 'true' : null"
          data-testid="turn-newer"
          :aria-label="attn ? `Next turn (newer): ${newerText}` : 'Next turn (newer)'"
          :title="attn ? `${newerText}. Shift+click or End: newest turn` : 'Newer turn (→)'"
          aria-keyshortcuts="ArrowRight End"
          :disabled="!turn || turn.number >= latest"
          @click="onNewer"
        >›</button>
        <button type="button" class="pf-ib" data-testid="turn-close" aria-label="Close turn panel" title="Close (Esc)" @click="$emit('close')">×</button>
      </div>
    </div>
    <div v-if="turn || modeLabel" class="pf-tp-meta" data-testid="turn-meta">
      <template v-if="turn">
        <!-- issue #2544: on a turn waiting on the owner the status word becomes the "Action needed" control (it takes the status's place,
             so the header does not grow); activating it scrolls to the prompt block and focuses its heading -->
        <button
          v-if="actionNeeded > 0"
          type="button"
          class="pf-action"
          data-testid="turn-action-needed"
          :aria-label="actionNeeded > 1 ? `Action needed, waiting on you, ${actionNeeded} prompts: go to the first` : 'Action needed, waiting on you: go to the prompt'"
          title="Go to what needs your answer"
          @click="$emit('jump-action')"
        ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l10 18H2z" /><path d="M12 10v5" /><path d="M12 18.2v.01" /></svg><span class="pf-act-label">Action needed</span><span v-if="actionNeeded > 1" class="pf-nt-count" data-testid="turn-action-count">{{ actionNeeded }}</span></button>
        <PortfolioTurnRef v-else-if="turn.status === 'continued'" class="pf-mi pf-cont" testid="turn-status" :lead="statusText" :turn="turn.continued_in ?? turn.number + 1" @jump="$emit('jump', $event)" />
        <b v-else-if="showStatus" class="pf-mi" data-testid="turn-status">{{ statusText }}</b>
        <span v-else class="pf-sr" data-testid="turn-status-sr">{{ statusText }}</span>
        <!-- issue #2596: turn number and who started it are not shown, they stay for screen readers -->
        <span class="pf-sr">Turn {{ turn.number }} of {{ latest }}{{ turn.number === latest ? ' (latest)' : '' }}{{ runText ? ' in this run' : '' }}</span>
        <span v-if="runText" class="pf-runchip" data-testid="turn-run">{{ runText }}</span>
        <span class="pf-sr">Started by {{ by }}</span>
        <span v-if="dur" class="pf-mi pf-durwrap">
          <button
            type="button"
            class="pf-dur"
            data-testid="turn-duration"
            :aria-label="`${dur}. ${timeTip}`"
            :aria-describedby="durTipId"
            :title="timeTip"
            @click="durOpen = !durOpen"
            @blur="durOpen = false"
          >{{ dur }}</button>
          <span v-show="durOpen" :id="durTipId" class="pf-durtip" role="tooltip" data-testid="turn-duration-tip">{{ timeTip }}</span>
        </span>
        <span v-if="project" class="pf-mi pf-show-sm" data-testid="turn-project">{{ project }}</span>
      </template>
      <button
        v-if="modeLabel"
        ref="modeBtn"
        type="button"
        class="pf-modechip pf-mi"
        data-testid="turn-mode"
        aria-haspopup="menu"
        :aria-label="`Permission mode: ${modeLabel}. Change`"
        :title="modeBlocked || 'Change the permission mode'"
        :disabled="!!modeBlocked"
        @click="$emit('mode-picker', modeBtn)"
      ><span class="pf-mode-icon" aria-hidden="true">{{ modeIcon }}</span><span class="pf-mode-name">{{ modeLabel }}</span><span class="pf-mode-caret" aria-hidden="true">▾</span></button>
    </div>
    <!-- issue #2543: a finished turn does not restate its headline (the list entry and the final message carry it); the text stays in the
         DOM, visually hidden, as the dialog's accessible description -->
    <h3 :id="headlineId" class="pf-tp-title" :class="{ 'pf-sr': !showHeadline }" data-testid="turn-headline">{{ headline }}</h3>
  </header>
</template>

<script setup>
import { computed, ref } from 'vue'
import { permissionModeIcon } from '@/utils/permissionModes'
import PortfolioMenuButton from './PortfolioMenuButton.vue'
import PortfolioTurnRef from './PortfolioTurnRef.vue'
import { bucketOfStatusKey, BUCKET_LABELS } from '@/utils/sessionBucket'
import { OPEN_SESSION_LABEL, elapsedSeconds, formatDateTime, formatDuration, headlineFor, startedBy, turnStatusLabel } from '@/utils/portfolioTurns'

// Issue #2460: header of the turn panel: status shape + name + project, meta line, headline, icon buttons.
const props = defineProps({
  // issue #2618: the search icon (the panel owns the bar)
  searchAvailable: { type: Boolean, default: false }, searchOpen: { type: Boolean, default: false }, searchControls: { type: String, default: null },
  name: { type: String, default: '' },
  project: { type: String, default: '' },
  turn: { type: Object, default: null },
  latest: { type: Number, default: 0 },
  nowMs: { type: Number, default: 0 },
  // issue #2682: an archived run reads gray whatever the live session does
  archived: { type: Boolean, default: false },
  canMarkRead: { type: Boolean, default: false },
  fallbackStatus: { type: Object, default: null },
  headlineText: { type: String, default: '' },
  titleId: { type: String, required: true },
  headlineId: { type: String, required: true },
  // issue #2485: the session actions menu ({getItems, onSelect}), the current permission mode and why it cannot change now
  sessionId: { type: String, default: '' },
  menu: { type: Object, default: null },
  modeLabel: { type: String, default: '' },
  modeValue: { type: String, default: '' },
  modeBlocked: { type: String, default: '' },
  // issue #2514: newest turn that arrived while reading (null = none) and how many turns that is ahead of the shown one
  newTurn: { type: Number, default: null },
  newCount: { type: Number, default: 0 },
  // issue #2538: {show, pressed, disabled, reason} of the fly-in / split view toggle (null = none)
  layoutToggle: { type: Object, default: null },
  // issue #2543: false on a finished turn (the headline is then only the accessible description)
  showHeadline: { type: Boolean, default: true },
  // issue #2544: number of prompts waiting for the owner on the viewed turn (0 = no pill)
  actionNeeded: { type: Number, default: 0 },
  // issue #2537: "Run 3 · since reset Dec 1" for a session its owner has reset (empty = never reset: no change)
  runText: { type: String, default: '' },
  // issue #2548: label of the open-session button in an archived run ("View in archive at this turn"); empty = the live label
  openLabel: { type: String, default: '' },
})
const emit = defineEmits(['mark-read', 'open-session', 'step', 'close', 'jump', 'mode-picker', 'jump-newest', 'toggle-layout', 'jump-action', 'search'])
const modeBtn = ref(null)
// issue #2585: the Next button itself signals newer turns (count and newest number come from the "New turn" notice); never on a disabled button
const attn = computed(() => !!props.turn && !!props.newTurn && props.turn.number < props.latest)
const newerText = computed(() => {
  if (!attn.value) return ''
  const n = Math.max(1, props.newCount)
  return n > 1 ? `${n} newer turns available (newest: turn ${props.newTurn})` : `1 newer turn available (turn ${props.newTurn})`
})
// Shift+click jumps to the newest turn; a plain click steps one turn
function onNewer(e) { emit(e.shiftKey ? 'jump-newest' : 'step', ...(e.shiftKey ? [] : [1])) }
const reasonId = `${props.titleId}-layout-reason`

// issue #2682: the header takes the SESSION's state colour (never the viewed turn's); the state is a tooltip and screen reader text
const accent = computed(() => (props.archived ? 'archived' : bucketOfStatusKey(props.fallbackStatus?.key)))
const accentLabel = computed(() => (accent.value === 'archived' ? 'Archived run' : `Session state: ${BUCKET_LABELS[accent.value]}`))
const statusText = computed(() => turnStatusLabel(props.turn))
const by = computed(() => startedBy(props.turn))
const dur = computed(() => {
  const s = elapsedSeconds(props.turn, props.nowMs)
  const d = formatDuration(s)
  return d && props.turn?.ended_at == null ? `${d} so far` : d
})
const durOpen = ref(false)
const durTipId = `${props.titleId}-time`
// issue #2596: the date and time live in the duration's tooltip: start, and for a finished turn the end
const timeTip = computed(() => {
  const start = formatDateTime(props.turn?.started_at)
  const end = props.turn?.ended_at != null ? formatDateTime(props.turn.ended_at) : ''
  return [start && `Started ${start}`, end && `Ended ${end}`].filter(Boolean).join(', ')
})
// the status word only where the title's status icon does not say it (done / running / waiting are the icon's and the Action needed control's)
const showStatus = computed(() => !!props.turn && !['done', 'running', 'waiting_on_you'].includes(props.turn.status))
const modeIcon = computed(() => permissionModeIcon(props.modeValue))
const headline = computed(() => props.headlineText || (props.turn ? headlineFor(props.turn) : ''))
</script>

<style scoped>
.pf-tp-head { --pf-muted: color-mix(in srgb, var(--pf-text) 97%, var(--pf-bg)); --pf-hs: var(--pf-st-stopped); --pf-hs-pct: var(--pf-tint-head); flex: none; padding: 8px 14px; background: color-mix(in srgb, var(--pf-hs) var(--pf-hs-pct), var(--pf-bg)); border-bottom: 1px solid var(--pf-line); box-shadow: inset 0 -3px 0 var(--pf-hs); }
/* issue #2682: running purple, waiting yellow, error red (strong tint), idle green, off / archived gray (a little fainter) */
.pf-hs-working { --pf-hs: var(--pf-st-processing);  }
.pf-hs-waiting { --pf-hs: var(--pf-st-paused);  }
.pf-hs-error { --pf-hs: var(--pf-st-error);  }
.pf-hs-idle { --pf-hs: var(--pf-st-idle); }
.pf-hs-off, .pf-hs-archived { --pf-hs: var(--pf-st-stopped); --pf-hs-pct: var(--pf-tint-head-off); }
.pf-tp-r1 { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pf-tp-name { margin: 0; font-size: 16px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-tp-proj { color: var(--pf-muted); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.pf-nt-count { min-width: 18px; padding: 0 5px; border-radius: 9px; background: var(--pf-accent); color: var(--pf-card); font-size: 11px; font-weight: 700; line-height: 18px; text-align: center; }
.pf-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.pf-tp-tools { margin-left: auto; display: flex; gap: 4px; flex: none; align-items: center; }
.pf-vsep { width: 1px; height: 22px; background: var(--pf-line); margin: 0 2px; }
.pf-ib { position: relative; width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); border: 1px solid var(--pf-line); border-radius: var(--hdr-btn-radius, 6px); background: var(--pf-card); color: var(--pf-text); font-size: 15px; line-height: 1; padding: 0; cursor: pointer; }
.pf-ib svg { display: block; margin: auto; width: var(--hdr-icon-size, 16px); height: var(--hdr-icon-size, 16px); fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.pf-ib:disabled, .pf-ib[aria-disabled='true'] { opacity: 0.4; cursor: default; }
.pf-ib.pf-on { background: var(--pf-accent-soft); border-color: var(--pf-accent); }
.pf-ib:not(:disabled):not([aria-disabled='true']):hover { background: var(--pf-accent-soft); }
.pf-tp-meta { margin: 2px 0 0 24px; display: flex; flex-wrap: wrap; align-items: center; gap: 0 6px; font-size: 12.5px; color: var(--pf-muted); }
.pf-tp-meta b, .pf-cont { color: var(--pf-text); }
.pf-tp-meta b { font-weight: 700; }
.pf-mi ~ .pf-mi:not(.pf-modechip)::before { content: '·'; margin-right: 6px; }
.pf-runchip { padding: 0 8px; border: 1px solid var(--pf-line); border-radius: 999px; line-height: 18px; color: var(--pf-text); white-space: nowrap; }
.pf-durwrap { position: relative; display: inline-flex; align-items: center; }
.pf-dur { padding: 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: help; text-decoration: underline dotted; text-underline-offset: 3px; }
.pf-durtip { position: absolute; top: 100%; left: 0; z-index: 3; margin-top: 4px; padding: 4px 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; white-space: nowrap; box-shadow: 0 2px 8px color-mix(in srgb, var(--pf-text) 20%, transparent); }
.pf-mode-icon { font-size: 14px; }
.pf-mode-name { margin-left: 5px; color: var(--pf-text); font-weight: 700; }
.pf-mode-caret { margin-left: 4px; }
.pf-modechip { min-height: var(--hdr-btn-size, 28px); padding: 0 6px; border: 0; border-radius: 6px; background: transparent; color: var(--pf-muted); font-size: 12.5px; cursor: pointer; }
.pf-modechip:not(:disabled):hover { background: var(--pf-accent-soft); }
.pf-modechip:disabled { cursor: default; opacity: 0.7; }
.pf-tp-title { margin: 4px 0 0; font-size: 15px; line-height: 1.35; font-weight: 700; overflow-wrap: anywhere; }
.pf-show-sm { display: none; }
/* issue #2585: newer turns exist: the whole Next button takes the solid accent fill (--pf-on-accent arrow, contrast-gated pair) and one attention pulse */
.pf-ib.pf-attn:not(:disabled), .pf-ib.pf-attn:not(:disabled):hover { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 700; }
@media (prefers-reduced-motion: no-preference) { .pf-ib.pf-attn { animation: pf-next-attn 0.9s ease-out 1; } @keyframes pf-next-attn { 0% { box-shadow: 0 0 0 0 var(--pf-accent-btn); } 100% { box-shadow: 0 0 0 8px transparent; } } }
.pf-action { flex: none; display: inline-flex; align-items: center; gap: 5px; min-height: var(--hdr-btn-size, 28px); padding: 0 10px; border: 2px solid var(--pf-st-paused); border-radius: 999px; background: color-mix(in srgb, var(--pf-st-paused) 14%, var(--pf-card)); color: var(--pf-text); font-size: 12.5px; font-weight: 700; white-space: nowrap; cursor: pointer; }
.pf-action svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.pf-action:hover { background: var(--pf-card); }
@media (max-width: 599.98px) {
  .pf-tp-head { padding: 8px 10px 6px; }
  .pf-hide-sm { display: none; }
  .pf-show-sm { display: inline; }
  .pf-tp-meta { margin-left: 0; gap: 0 8px; }
  /* the dot separators give way to the gap so the fewer items always fit one row at 360 px */
  .pf-mi ~ .pf-mi:not(.pf-modechip)::before { content: none; }
}
/* issue #2596: phones (< 768 px) show the mode as its icon only */
@media (max-width: 767.98px) { .pf-mode-name, .pf-mode-caret { display: none; } .pf-modechip { padding: 0 4px; } }
/* Issue #2549: on a coarse pointer the VISUAL boxes stay at the chrome size (28 px) and the hit area grows through a transparent ::before (same
   technique as the Overview / Portfolio switch), so the header does not get taller. Icon buttons: 34 x 44 px (the 6 px gap keeps neighbours from
   overlapping; 44 px wide is not available in a 360 px row, documented compromise: >= 34 px wide, 44 px tall). Pills and chips in the wrapping meta
   row: 36 px tall hit areas (a 44 px box would overlap the line above / below, the AC2 fallback). */
@media (pointer: coarse) {
  .pf-tp-tools { gap: 6px; }
  .pf-ib::before { content: ''; position: absolute; inset: -9px -4px; }
  .pf-modechip, .pf-dur, .pf-action { position: relative; }
  .pf-action::before { content: ''; position: absolute; inset: -5px 0; }
  /* 44 px hit areas for the icon-only mode control and the duration, overlaying the row's own spacing (the header does not grow) */
  .pf-modechip::before, .pf-dur::before { content: ''; position: absolute; inset: -8px -6px; margin: 0; }
}
</style>
