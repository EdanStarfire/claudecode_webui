<template>
  <div class="pf-hb" data-testid="search-hitbar">
    <div class="pf-hb-main">
      <span class="pf-hb-pos" data-testid="search-hit-pos">Result {{ index + 1 }} of {{ total }}{{ hasMore ? '+' : '' }} · “{{ query.trim() }}”</span>
      <span class="pf-hb-tools">
        <button type="button" class="pf-hb-btn" data-testid="search-hit-newer" :disabled="busy" aria-label="Newer result" title="Newer result" @click="$emit('prev')">‹ Newer</button>
        <button type="button" class="pf-hb-btn" data-testid="search-hit-older" :disabled="busy" aria-label="Older result" title="Older result" @click="$emit('next')">Older ›</button>
        <button type="button" class="pf-hb-btn" data-testid="search-hit-results" :aria-expanded="resultsOpen ? 'true' : 'false'" :aria-controls="resultsId" @click="$emit('results')">Results</button>
        <button type="button" class="pf-hb-btn" data-testid="search-hit-clear" aria-label="End search" title="End search (Esc)" @click="$emit('clear')">×</button>
      </span>
    </div>
    <p v-if="notice" class="pf-hb-notice" role="status" data-testid="search-hit-notice">
      {{ notice }}
      <button type="button" class="pf-hb-link" data-testid="search-hit-open" @click="$emit('open-session')">Open in session at this match</button>
    </p>
  </div>
</template>

<script setup>
// Issue #2618: the slim bar under the search row while a result is active (stays after selecting): position, Newer / Older
// (the composable's next/prev), "Results" (reopen the list), end search. `notice` explains a hit the panel cannot show.
defineProps({
  index: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  hasMore: { type: Boolean, default: false },
  query: { type: String, default: '' },
  busy: { type: Boolean, default: false },
  notice: { type: String, default: '' },
  resultsOpen: { type: Boolean, default: false },
  resultsId: { type: String, default: 'pf-search-results' },
})
defineEmits(['next', 'prev', 'results', 'clear', 'open-session'])
</script>

<style scoped>
.pf-hb { flex: none; padding: 5px 14px; border-bottom: 1px solid var(--pf-line); background: var(--pf-accent-soft); min-width: 0; font-size: 12.5px; }
.pf-hb-main { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 10px; }
.pf-hb-pos { min-width: 0; overflow-wrap: anywhere; }
.pf-hb-tools { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.pf-hb-btn { min-height: 28px; padding: 0 9px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
.pf-hb-btn:hover:not(:disabled) { background: var(--pf-panel); }
.pf-hb-notice { margin: 4px 0 0; overflow-wrap: anywhere; }
.pf-hb-link { padding: 0; border: 0; background: none; color: var(--pf-accent); text-decoration: underline; font: inherit; cursor: pointer; min-height: 28px; }
:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
@media (max-width: 599.98px) { .pf-hb { padding: 5px 10px; } }
@media (pointer: coarse) { .pf-hb-btn, .pf-hb-link { min-height: 44px; } .pf-hb-btn { min-width: 44px; } }
</style>
