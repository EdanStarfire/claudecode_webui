<template>
  <div :id="id" class="pf-sr-list" role="region" aria-label="Search results" data-no-step data-testid="search-results">
    <p class="pf-sr-live" role="status" aria-live="polite" data-testid="search-live">{{ liveText }}</p>
    <div v-if="busyBar" class="pf-sr-prog" aria-hidden="true"><i :style="{ width: (percent ?? 8) + '%' }" /></div>
    <div v-if="phase === 'error'" class="pf-sr-note" data-testid="search-error">
      <p>{{ errorText }}</p>
      <button type="button" class="pf-sr-btn" data-testid="search-retry" @click="$emit('retry')">Retry</button>
    </div>
    <div v-else-if="phase === 'searching' && !matches.length" class="pf-sr-skel" aria-hidden="true" data-testid="search-searching"><i /><i /><i /></div>
    <p v-else-if="phase === 'server' && !matches.length" class="pf-sr-note" data-testid="search-empty">
      {{ hasMore ? 'No results yet.' : `No results for “${query.trim()}”.` }}
    </p>
    <ul v-if="matches.length" class="pf-sr-ul" :aria-label="`${matches.length}${hasMore ? '+' : ''} results, newest first`">
      <li v-for="(m, i) in matches" :key="`${m.messageId}|${m.toolId}|${m.field}|${m.matchStart}`">
        <button type="button" class="pf-sr-row" :aria-current="i === currentIndex ? 'true' : null" :data-testid="'search-result'" @click="$emit('select', i)">
          <span class="pf-sr-head"><b>{{ turnText(m) }}</b><span class="pf-sr-kind">{{ kindOf(m) }}</span></span>
          <span class="pf-sr-snip">{{ parts(m).before }}<mark v-if="parts(m).hit">{{ parts(m).hit }}</mark>{{ parts(m).after }}</span>
        </button>
      </li>
      <li v-if="hasMore" ref="sentinel" class="pf-sr-more">
        <button type="button" class="pf-sr-btn" :disabled="loadingMore" data-testid="search-more" @click="$emit('load-more')">{{ loadingMore ? 'Loading…' : 'Load more results' }}</button>
      </li>
    </ul>
    <p v-if="phase === 'server' && error" class="pf-sr-note" data-testid="search-page-error">Could not load more results. <button type="button" class="pf-sr-btn" @click="$emit('load-more')">Retry</button></p>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { resultKind, splitSnippet } from '@/utils/portfolioSearch'

// Issue #2618: the result list, an overlay inside the panel's body wrapper (never over the header or the reply bar; on a phone it
// fills the body). Text only: snippets are split around the query and the hit is a <mark>, never v-html.
const props = defineProps({
  id: { type: String, default: 'pf-search-results' },
  matches: { type: Array, default: () => [] },
  phase: { type: String, default: 'idle' },
  error: { type: String, default: null },
  hasMore: { type: Boolean, default: false },
  loadingMore: { type: Boolean, default: false },
  percent: { type: Number, default: null },
  query: { type: String, default: '' },
  currentIndex: { type: Number, default: -1 },
  // (match) -> turn number | 0 (before the first turn) | null (index not known yet)
  turnOf: { type: Function, default: () => null },
  // (match) -> the full turn when known (the kind label "your message")
  turnData: { type: Function, default: () => null },
})
const emit = defineEmits(['select', 'load-more', 'retry'])
const sentinel = ref(null)

const turnText = (m) => { const n = props.turnOf(m); return n === 0 ? 'Start' : n ? `Turn ${n}` : 'Turn …' }
const kindOf = (m) => resultKind(m, props.turnData(m))
const parts = (m) => splitSnippet(m.snippet, props.query)
const busyBar = computed(() => props.phase === 'searching' || props.loadingMore || (props.phase === 'server' && props.hasMore && props.percent != null))
const errorText = computed(() => ({
  busy: 'Search is busy with another request. Try again in a moment.',
  stale: 'The history changed while searching. Search again.',
}[props.error] || 'Search failed.'))
const liveText = computed(() => {
  if (props.phase === 'error') return errorText.value
  if (props.phase === 'searching') return 'Searching…'
  if (props.phase !== 'server') return ''
  if (!props.matches.length) return props.hasMore ? 'No results yet, still searching.' : 'No results.'
  return `${props.matches.length}${props.hasMore ? '+' : ''} results${props.hasMore && props.percent != null ? `, searched ${props.percent}%` : ''}.`
})

let io = null
watch(sentinel, (el) => {
  io?.disconnect(); io = null
  if (!el || typeof IntersectionObserver === 'undefined') return
  io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting) && props.hasMore && !props.loadingMore) emit('load-more') })
  io.observe(el)
})
onBeforeUnmount(() => io?.disconnect())
defineExpose({ focusFirst: () => nextTick(() => document.getElementById(props.id)?.querySelector('button.pf-sr-row')?.focus()) })
</script>

<style scoped>
.pf-sr-list { position: absolute; inset: 0; z-index: 6; overflow: auto; padding: 8px 14px 16px; background: var(--pf-card); overscroll-behavior: contain; min-width: 0; }
.pf-sr-live { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
.pf-sr-prog { height: 3px; margin: 0 0 6px; border-radius: 2px; background: var(--pf-line); overflow: hidden; }
.pf-sr-prog i { display: block; height: 100%; background: var(--pf-accent); }
.pf-sr-skel i { display: block; height: 14px; margin: 12px 0; border-radius: 4px; background: var(--pf-panel); }
.pf-sr-note { margin: 8px 0; padding: 8px 10px; border: 1px dashed var(--pf-line); border-radius: 6px; background: var(--pf-panel); color: var(--pf-muted); overflow-wrap: anywhere; }
.pf-sr-note p { margin: 0 0 6px; }
.pf-sr-ul { list-style: none; margin: 0; padding: 0; }
.pf-sr-ul li { border-top: 1px solid var(--pf-line); }
.pf-sr-ul li:first-child { border-top: 0; }
.pf-sr-row { display: block; width: 100%; min-width: 0; padding: 7px 8px; border: 0; border-left: 3px solid transparent; background: transparent; color: var(--pf-text); text-align: left; font: inherit; font-size: 13px; cursor: pointer; }
.pf-sr-row:hover { background: var(--pf-accent-soft); }
.pf-sr-row[aria-current='true'] { border-left-color: var(--pf-accent); background: var(--pf-accent-soft); }
.pf-sr-head { display: flex; gap: 8px; align-items: baseline; font-size: 12px; }
.pf-sr-kind { color: var(--pf-muted); }
.pf-sr-snip { display: block; margin-top: 2px; overflow-wrap: anywhere; color: var(--pf-text); }
.pf-sr-snip mark { background: var(--pf-accent-soft); color: var(--pf-text); font-weight: 700; text-decoration: underline; padding: 0 1px; border-radius: 2px; }
.pf-sr-more { padding: 8px 0; text-align: center; }
.pf-sr-btn { min-height: 32px; padding: 0 12px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
.pf-sr-btn:hover:not(:disabled) { background: var(--pf-accent-soft); }
:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: -2px; }
@media (max-width: 599.98px) { .pf-sr-list { padding: 8px 10px 14px; } }
@media (pointer: coarse) { .pf-sr-row { min-height: 44px; } .pf-sr-btn { min-height: 44px; } }
</style>
