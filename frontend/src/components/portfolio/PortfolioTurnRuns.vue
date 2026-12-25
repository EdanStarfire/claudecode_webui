<template>
  <section class="pf-runs" data-testid="turn-runs" aria-label="Previous runs">
    <h4 class="pf-runs-h">
      <button
        type="button"
        class="pf-runs-toggle"
        :aria-expanded="open ? 'true' : 'false'"
        :aria-controls="listId"
        data-testid="turn-runs-toggle"
        @click="open = !open"
      >
        <span class="pf-runs-caret" :class="{ open }" aria-hidden="true">&#9656;</span>
        Previous runs · {{ count }}
      </button>
    </h4>
    <div v-show="open" :id="listId" class="pf-runs-body" data-testid="turn-runs-list">
      <p v-if="entry.status === 'loading' && !runs.length" class="pf-runs-note" role="status">Loading runs…</p>
      <div v-else-if="entry.status === 'error' && !runs.length" class="pf-runs-note" role="alert" data-testid="turn-runs-error">
        {{ entry.error }}
        <button type="button" class="pf-btn pf-sm" data-testid="turn-runs-retry" @click="$emit('retry')">Retry</button>
      </div>
      <ul v-else class="pf-runs-list">
        <li v-for="r in runs" :key="r.number" class="pf-run" :data-run="r.number" :data-available="r.available ? 'true' : 'false'">
          <div class="pf-run-main">
            <b class="pf-run-n">Run {{ r.number }}</b>
            <span class="pf-run-range">{{ range(r) }}</span>
            <span v-if="r.turns != null" class="pf-run-turns">· {{ r.turns }} {{ r.turns === 1 ? 'turn' : 'turns' }}</span>
            <span v-if="!r.available" :id="`${listId}-r${r.number}`" class="pf-run-off" data-testid="turn-run-unavailable">{{ shortReason(r.reason) }}</span>
          </div>
          <button
            type="button"
            class="pf-btn pf-run-open"
            :disabled="!r.available"
            :aria-label="r.available ? `Open run ${r.number}` : `Open run ${r.number}, unavailable: ${longReason(r.reason)}`"
            :aria-describedby="r.available ? null : `${listId}-r${r.number}`"
            :title="r.available ? `Open run ${r.number} (read-only)` : longReason(r.reason)"
            data-testid="turn-run-open"
            @click="$emit('open', r)"
          >Open</button>
        </li>
      </ul>
      <p v-if="truncated" class="pf-runs-note" data-testid="turn-runs-truncated">Only the newest runs are listed.</p>
    </div>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'
import { formatRunRange } from '@/utils/portfolioRuns'
import { runUnavailableText } from '@/utils/portfolioTurns'

// Issue #2548: the "Previous runs · N" disclosure below the current turn. Collapsed by default, never persisted. The list is
// the run list API (owner resets joined with the reset archives); no archive content is read until Open.
const props = defineProps({
  entry: { type: Object, required: true }, // runs store entry {status, runs, runCount, truncated, error}
  now: { type: Number, default: () => Date.now() },
})
defineEmits(['open', 'retry'])
const open = ref(false)
const uid = Math.random().toString(36).slice(2, 8)
const listId = `pf-runs-${uid}`
const runs = computed(() => props.entry.runs ?? [])
const count = computed(() => props.entry.runCount ?? runs.value.length)
const truncated = computed(() => !!props.entry.truncated)
const range = (r) => formatRunRange(r.startedMs, r.endedMs, props.now)
const shortReason = (reason) => (reason === 'no_archive' ? 'No archive kept' : reason === 'archive_empty' ? 'Archive is empty' : 'Unavailable')
const longReason = (reason) => runUnavailableText(reason)
</script>

<style scoped>
.pf-runs { border-top: 1px solid var(--pf-line); padding-top: 10px; margin-top: 4px; }
.pf-runs-h { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
.pf-runs-toggle { display: inline-flex; align-items: center; gap: 6px; min-height: 34px; padding: 0 4px; border: 0; background: transparent; color: var(--pf-muted); font: inherit; font-weight: 600; text-transform: inherit; letter-spacing: inherit; cursor: pointer; }
.pf-runs-toggle:hover { color: var(--pf-text); }
.pf-runs-caret { display: inline-block; transition: transform 120ms; }
.pf-runs-caret.open { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .pf-runs-caret { transition: none; } }
.pf-runs-body { margin-top: 6px; }
.pf-runs-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); }
.pf-run { display: flex; align-items: center; gap: 10px; padding: 6px 10px; min-height: 44px; }
.pf-run + .pf-run { border-top: 1px solid var(--pf-line); }
.pf-run-main { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: baseline; }
.pf-run-range, .pf-run-turns { color: var(--pf-muted); font-size: 12.5px; }
.pf-run-off { font-size: 12px; border: 1px dashed var(--pf-line); border-radius: 9px; padding: 0 8px; color: var(--pf-muted); }
.pf-run[data-available='false'] .pf-run-n { color: var(--pf-muted); }
.pf-btn { min-height: 32px; padding: 0 12px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
.pf-btn:hover:not(:disabled) { background: var(--pf-accent-soft); }
.pf-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.pf-run-open { flex: none; min-width: 64px; border-color: var(--pf-accent); color: var(--pf-accent); font-weight: 600; }
.pf-run-open:disabled { border-color: var(--pf-line); color: var(--pf-muted); }
.pf-runs-note { margin: 4px 0 0; font-size: 12.5px; color: var(--pf-muted); }
:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
/* touch targets reach 44 px on a coarse pointer (issue #2487) */
@media (pointer: coarse) { .pf-runs-toggle, .pf-btn, .pf-run-open { min-height: 44px; } }
</style>
