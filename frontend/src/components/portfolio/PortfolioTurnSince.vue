<template>
  <section class="pf-since" aria-labelledby="pf-since-h" data-testid="turn-since">
    <h4 id="pf-since-h">{{ title }}</h4>
    <button v-if="canLoadMore" type="button" class="pf-btn pf-sm" data-testid="turn-load-older" @click="$emit('load-older')">Load older turns</button>
    <ul ref="list" class="pf-since-list">
      <li v-for="h in items" :key="h.number">
        <button type="button" :aria-current="h.number === current ? 'true' : null" :data-turn="h.number" @click="$emit('jump', h.number)">
          <span class="pf-tn">Turn {{ h.number }}</span>
          <span v-if="isWaiting(h)" class="pf-wait" data-testid="turn-since-waiting"><span aria-hidden="true"><PortfolioStatusDot :status="waitingVisual" /></span> Waiting on you</span>
          <span class="pf-hl">{{ headlineFor(h) }}</span>
          <span v-if="h.number === current" class="pf-here">viewing</span>
          <span class="pf-tm">{{ formatClock(h.ended_at ?? h.started_at) }}</span>
        </button>
      </li>
    </ul>
  </section>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { formatClock, headlineFor, turnVisual } from '@/utils/portfolioTurns'
import PortfolioStatusDot from './PortfolioStatusDot.vue'

// Issue #2460: "Since you last looked" (chronological: oldest first; the viewed turn is highlighted and scrolled into view).
const props = defineProps({
  since: { type: Object, required: true }, // {mode, items, unreadCount}
  current: { type: Number, default: null },
  hasMore: { type: Boolean, default: false },
})
defineEmits(['jump', 'load-older'])
const list = ref(null)
const items = computed(() => props.since.items)
const waitingVisual = turnVisual('waiting_on_you')
const waitingNumbers = computed(() => props.since.waitingNumbers ?? [])
const isWaiting = (h) => waitingNumbers.value.includes(h.number)
// Issue #2545: a turn waiting on the owner is never "up to date"; a running one is "Nothing new yet".
const title = computed(() => {
  const { mode, unreadCount, waitingCount } = props.since
  const waiting = waitingCount > 0 ? ` · Waiting on you · ${waitingCount} ${waitingCount === 1 ? 'prompt' : 'prompts'}` : ''
  if (mode === 'run') return `Turns in this run · ${items.value.length} ${items.value.length === 1 ? 'turn' : 'turns'} loaded · oldest first`
  if (mode === 'unread') return `Since you last looked · ${unreadCount} new${waiting} · oldest first`
  if (mode === 'waiting') return `Waiting on you · ${waitingCount} ${waitingCount === 1 ? 'prompt' : 'prompts'} · recent turns, oldest first`
  if (mode === 'running') return 'Nothing new yet · running · recent turns, oldest first'
  return 'You’re up to date · recent turns, oldest first'
})
const canLoadMore = computed(() => props.hasMore && (props.since.mode === 'unread' || props.since.mode === 'run'))

function reveal() {
  const sl = list.value
  const cur = sl?.querySelector('[aria-current]')
  if (!sl || !cur) return
  sl.scrollTop = cur.parentElement.offsetTop - (sl.clientHeight - cur.offsetHeight) / 2
}
onMounted(reveal)
watch(() => [props.current, props.since.items.length], () => nextTick(reveal))
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-since-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--pf-line); border-radius: 6px; max-height: 168px; overflow: auto; background: var(--pf-card); position: relative; }
.pf-since-list li + li { border-top: 1px solid var(--pf-line); }
.pf-since-list button { display: flex; gap: 8px; width: 100%; min-height: 34px; padding: 5px 10px; align-items: baseline; text-align: left; border: 0; background: transparent; color: var(--pf-text); cursor: pointer; }
.pf-since-list button:hover { background: var(--pf-accent-soft); }
.pf-since-list button[aria-current='true'] { background: var(--pf-accent-soft); box-shadow: inset 4px 0 0 var(--pf-accent); font-weight: 700; }
.pf-tn { flex: none; font-weight: 700; min-width: 58px; }
.pf-hl { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-here { flex: none; font-size: 11px; border: 1px solid var(--pf-accent); border-radius: 9px; padding: 0 6px; }
.pf-wait { flex: none; display: inline-flex; gap: 4px; align-items: center; font-size: 11px; border: 1px solid var(--pf-st-paused); border-radius: 9px; padding: 0 6px; }
.pf-tm { flex: none; color: var(--pf-muted); font-size: 12px; }
.pf-btn { min-height: 32px; padding: 0 10px; margin-bottom: 6px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-since-list button, .pf-btn { min-height: 44px; }
}
</style>
