<template>
  <div class="pf-fur" :class="{ 'pf-fur-marked': marked }" :data-followup-id="row.id" :data-status="row.item.status" data-testid="fu-row">
    <button
      type="button" class="pf-fur-head" :aria-expanded="expanded ? 'true' : 'false'" :aria-controls="expanded ? listId : null"
      :aria-label="`${row.title}. ${STATUS_LABELS[row.item.status] || row.item.status}. ${row.count} ${row.count === 1 ? 'action' : 'actions'}`"
      data-testid="fu-toggle" @click="$emit('toggle')"
    >
      <span class="pf-fur-caret" aria-hidden="true">{{ expanded ? '▾' : '▸' }}</span>
      <span class="pf-fur-main">
        <span class="pf-fur-top">
          <span class="pf-fur-chip" :data-status="row.item.status" data-testid="fu-status">{{ STATUS_LABELS[row.item.status] || row.item.status }}</span>
          <span class="pf-fur-title" data-testid="fu-title">{{ row.title }}</span>
        </span>
        <span class="pf-fur-meta" data-testid="fu-meta">
          <span>Last: {{ row.last.verb }} by {{ row.last.who.toLowerCase() }}</span>
          <span :title="stamp(row.last.at)" data-testid="fu-last-time">{{ ago(row.last.at) }}</span>
          <span data-testid="fu-count">{{ row.count }} {{ row.count === 1 ? 'action' : 'actions' }}</span>
          <span v-if="actionMatch" class="pf-fur-match" data-testid="fu-action-match">matches an action</span>
        </span>
      </span>
    </button>
    <ol v-if="expanded" :id="listId" class="pf-fur-actions" :aria-label="`Actions on ${row.title}`" data-testid="fu-actions">
      <li v-if="row.truncated" class="pf-fur-note">Older actions are not shown.</li>
      <li v-for="a in row.actions" :key="a.key" class="pf-fua" data-testid="fu-action">
        <div class="pf-fua-line">
          <span class="pf-fua-verb" data-testid="fu-action-verb">{{ a.verb }}</span>
          <span class="pf-fua-who" data-testid="fu-action-who">by {{ a.who.toLowerCase() }}</span>
          <span class="pf-fua-time" :title="stamp(a.at)" data-testid="fu-action-time">{{ ago(a.at) }}</span>
          <button
            v-if="linkOf(a)" type="button" class="pf-fua-link" :aria-label="`Open ${linkText(linkOf(a))} where this happened`" data-testid="fu-action-link"
            @click="$emit('open-turn', { action: a, link: linkOf(a) })"
          >{{ linkText(linkOf(a)) }} ›</button>
        </div>
        <p v-if="a.text" class="pf-fua-text" data-testid="fu-action-text">{{ a.text }}</p>
        <p v-if="a.sent" class="pf-fua-sent" :data-sent="a.sent" data-testid="fu-action-sent">{{ SENT_TEXT[a.sent] }}</p>
      </li>
    </ol>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { formatDuration } from '@/utils/portfolioLabels'
import { SENT_TEXT, STATUS_LABELS, resolveTurnLink } from '@/utils/portfolioFollowups'

// Issue #2674: one follow-up of the tray: status, title, last action, its time and the action count; expands to its actions in time
// order. Everything the agent or owner wrote is rendered as plain text. An action's turn link exists only when its turn can be opened.
const props = defineProps({
  row: { type: Object, required: true },
  expanded: { type: Boolean, default: false },
  marked: { type: Boolean, default: false },
  nowMs: { type: Number, default: 0 },
  liveRun: { type: Number, default: null },
  runs: { type: Array, default: () => [] },
  query: { type: String, default: '' },
})
defineEmits(['toggle', 'open-turn'])
const listId = `pf-fu-${Math.random().toString(36).slice(2, 8)}`
const ago = (at) => (at ? `${formatDuration(props.nowMs - at)} ago` : '')
const stamp = (at) => (at ? new Date(at).toLocaleString() : '')
const linkOf = (a) => resolveTurnLink(a, props.liveRun, props.runs)
const linkText = (l) => (l.kind === 'current' ? `Turn ${l.turn}` : `Run ${l.run} · turn ${l.turn}`)
const actionMatch = computed(() => {
  const q = props.query.trim().toLowerCase()
  return !!q && !props.row.title.toLowerCase().includes(q) && props.row.key.includes(q)
})
</script>

<style scoped>
.pf-fur { min-width: 0; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); }
.pf-fur-marked { border-color: var(--pf-accent); box-shadow: 0 0 0 2px var(--pf-accent-soft); }
.pf-fur-head { display: flex; align-items: flex-start; gap: 6px; width: 100%; min-height: 44px; padding: 7px 10px; border: 0; background: none; color: var(--pf-text); text-align: left; font: inherit; cursor: pointer; }
.pf-fur-head:hover { background: var(--pf-accent-soft); }
.pf-fur-head:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
.pf-fur-caret { flex: none; width: 1em; color: var(--pf-muted); line-height: 1.5; }
.pf-fur-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.pf-fur-top { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.pf-fur-chip { flex: none; padding: 0 6px; border: 1px solid var(--pf-line); border-radius: 9px; background: var(--pf-panel); font-size: 11.5px; font-weight: 700; }
.pf-fur-chip[data-status='open'] { border-color: var(--pf-accent); color: var(--pf-accent); }
.pf-fur-chip[data-status='done'], .pf-fur-chip[data-status='ignored'] { color: var(--pf-muted); }
.pf-fur-title { font-weight: 700; font-size: 13.5px; overflow-wrap: anywhere; }
.pf-fur-meta { display: flex; flex-wrap: wrap; gap: 2px 10px; font-size: 12px; color: var(--pf-muted); }
.pf-fur-match { color: var(--pf-accent); }
.pf-fur-actions { list-style: none; margin: 0; padding: 0 10px 8px 26px; display: flex; flex-direction: column; gap: 6px; }
.pf-fur-note { font-size: 12px; color: var(--pf-muted); }
.pf-fua { padding-left: 8px; border-left: 2px solid var(--pf-line); }
.pf-fua-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; font-size: 12.5px; }
.pf-fua-verb { font-weight: 700; }
.pf-fua-who, .pf-fua-time { color: var(--pf-muted); }
.pf-fua-link { position: relative; margin: 0; padding: 0 5px; border: 1px solid var(--pf-accent); border-radius: 4px; background: var(--pf-card); color: var(--pf-accent); font: inherit; font-weight: 600; line-height: 1.3; cursor: pointer; }
.pf-fua-link:hover { background: var(--pf-accent-soft); }
.pf-fua-link:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-fua-text { margin: 2px 0 0; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
.pf-fua-sent { margin: 2px 0 0; font-size: 12px; color: var(--pf-muted); }
.pf-fua-sent[data-sent='not_delivered'] { color: var(--pf-st-error); }
@media (pointer: coarse) { .pf-fua-link::before { content: ''; position: absolute; inset: -14px -6px; } .pf-fua { padding-top: 4px; padding-bottom: 4px; } }
</style>
