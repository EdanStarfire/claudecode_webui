<template>
  <div class="pf-ts" role="search" aria-label="Search this session" data-testid="turn-search">
    <button
      v-if="!open" ref="openBtn" type="button" class="pf-ts-btn" aria-expanded="false" :aria-controls="resultsId" data-testid="turn-search-open"
      @click="$emit('open')"
    ><span aria-hidden="true">⌕</span> {{ label }}</button>
    <div v-else class="pf-ts-field">
      <input
        ref="inputEl" :value="query" type="search" class="pf-ts-input" data-testid="turn-search-input" autocomplete="off" spellcheck="false"
        :aria-label="label" :placeholder="label" :aria-controls="resultsId" aria-expanded="true"
        @input="$emit('update:query', $event.target.value)" @keydown.enter.prevent="$emit('submit')" @keydown.down.prevent="$emit('submit')"
      >
      <button v-if="query" type="button" class="pf-ts-x" data-testid="turn-search-clear" aria-label="Clear search text" @click="clear">×</button>
      <button type="button" class="pf-ts-x pf-ts-close" data-testid="turn-search-close" aria-label="Close search" title="Close search (Esc)" @click="$emit('close')">Close</button>
    </div>
  </div>
</template>

<script setup>
import { nextTick, ref } from 'vue'

// Issue #2618: the search row between the panel header and the tray row. Collapsed = one button; open = input + clear + close.
// Renders in every panel state (also an archived run: `label` says which). Results live in PortfolioSearchResults.
defineProps({
  open: { type: Boolean, default: false },
  query: { type: String, default: '' },
  label: { type: String, default: 'Search session' },
  resultsId: { type: String, default: 'pf-search-results' },
})
const emit = defineEmits(['open', 'close', 'submit', 'update:query'])
const inputEl = ref(null)
const openBtn = ref(null)
function clear() { emit('update:query', ''); nextTick(() => inputEl.value?.focus()) }
defineExpose({ focusInput: () => nextTick(() => inputEl.value?.focus()), focusButton: () => nextTick(() => openBtn.value?.focus()) })
</script>

<style scoped>
.pf-ts { flex: none; padding: 6px 14px; border-bottom: 1px solid var(--pf-line); background: var(--pf-panel); min-width: 0; }
.pf-ts-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
.pf-ts-btn:hover { background: var(--pf-accent-soft); }
.pf-ts-field { display: flex; align-items: center; gap: 6px; min-width: 0; }
.pf-ts-input { flex: 1 1 auto; min-width: 0; min-height: 32px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; }
.pf-ts-x { flex: none; min-height: 30px; min-width: 30px; padding: 0 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 13px; cursor: pointer; }
.pf-ts-x:hover { background: var(--pf-accent-soft); }
:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
@media (max-width: 599.98px) { .pf-ts { padding: 6px 10px; } }
@media (pointer: coarse) { .pf-ts-btn, .pf-ts-x { min-height: 44px; } .pf-ts-x { min-width: 44px; } .pf-ts-input { min-height: 44px; } }
</style>
