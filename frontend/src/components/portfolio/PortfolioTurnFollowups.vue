<template>
  <section aria-labelledby="pf-tfu-h" data-testid="turn-followups">
    <h4 id="pf-tfu-h">Follow-ups in this turn · {{ items.length }}</h4>
    <ul class="pf-list">
      <li v-for="it in items" :key="it.action.key" class="pf-tfu" :class="{ 'pf-tfu-marked': it.row.id === markedId }" :data-followup-id="it.row.id" data-testid="turn-followup">
        <div class="pf-tfu-line">
          <span class="pf-tfu-verb" data-testid="turn-followup-verb">{{ it.action.verb }}</span>
          <span class="pf-tfu-who">by {{ it.action.who.toLowerCase() }}</span>
          <span class="pf-tfu-time" :title="it.action.at ? new Date(it.action.at).toLocaleString() : ''">{{ it.action.at ? `${formatDuration(nowMs - it.action.at)} ago` : '' }}</span>
          <span v-if="it.row.id === markedId" class="pf-tfu-flag" data-testid="turn-followup-marked">Opened from the follow-ups list</span>
        </div>
        <p class="pf-tfu-title" data-testid="turn-followup-title">{{ it.row.title }}</p>
        <p v-if="it.action.text" class="pf-tfu-text">{{ it.action.text }}</p>
        <button type="button" class="pf-tfu-open" :aria-label="`Open follow-up ${it.row.title} in the follow-ups list`" data-testid="turn-followup-open" @click="$emit('open', it.row.id)">Open in follow-ups ›</button>
      </li>
    </ul>
  </section>
</template>

<script setup>
import { formatDuration } from '@/utils/portfolioLabels'

// Issue #2674: "Follow-ups in this turn": the actions recorded in the viewed turn (all follow-ups, time order). Choosing one opens the
// tray at that follow-up; the one a turn link came from is marked. Agent- and owner-written text is shown as plain text.
defineProps({
  items: { type: Array, required: true }, // [{row, action}]
  markedId: { type: String, default: null },
  nowMs: { type: Number, default: 0 },
})
defineEmits(['open'])
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.pf-tfu { min-width: 0; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); padding: 7px 10px; }
.pf-tfu-marked { border-color: var(--pf-accent); box-shadow: 0 0 0 2px var(--pf-accent-soft); }
.pf-tfu-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; font-size: 12.5px; }
.pf-tfu-verb { font-weight: 700; }
.pf-tfu-who, .pf-tfu-time { color: var(--pf-muted); }
.pf-tfu-flag { padding: 0 6px; border: 1px solid var(--pf-accent); border-radius: 9px; background: var(--pf-accent-soft); color: var(--pf-accent); font-size: 11.5px; font-weight: 700; }
.pf-tfu-title { margin: 2px 0 0; font-weight: 700; font-size: 13.5px; overflow-wrap: anywhere; }
.pf-tfu-text { margin: 2px 0 0; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
.pf-tfu-open { position: relative; margin: 4px 0 0; padding: 0 5px; border: 1px solid var(--pf-accent); border-radius: 4px; background: var(--pf-card); color: var(--pf-accent); font: inherit; font-size: 12.5px; font-weight: 600; line-height: 1.4; cursor: pointer; }
.pf-tfu-open:hover { background: var(--pf-accent-soft); }
.pf-tfu-open:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
@media (pointer: coarse) { .pf-tfu-open::before { content: ''; position: absolute; inset: -14px -6px; } }
</style>
