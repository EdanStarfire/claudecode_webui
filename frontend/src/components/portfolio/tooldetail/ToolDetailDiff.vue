<template>
  <div class="td-diff" data-testid="tool-detail-diff">
    <p class="td-path" :title="diff.path">{{ diff.path || '(no path)' }} <span class="td-count"><span class="td-add">+{{ diff.added }}</span> <span class="td-del">−{{ diff.removed }}</span></span></p>
    <pre class="td-lines" tabindex="0" role="region" aria-label="Changes"><code><template v-for="(l, i) in diff.lines" :key="i"><span class="td-line" :class="`td-${l.type}`"><span class="td-sign" aria-hidden="true">{{ sign(l.type) }}</span><span class="td-sr">{{ word(l.type) }}</span>{{ l.content }}
</span></template></code></pre>
    <p v-if="diff.capped" class="td-note" data-testid="tool-detail-diff-capped">Diff shortened. Open the session at this call for the full change.</p>
  </div>
</template>

<script setup>
// Issue #2563: Edit / MultiEdit / Write / NotebookEdit as text lines with +/- glyphs (never HTML, never colour alone).
defineProps({ diff: { type: Object, required: true } })
const sign = (t) => (t === 'added' ? '+' : t === 'removed' ? '−' : t === 'hunk' ? '@' : ' ')
const word = (t) => (t === 'added' ? 'Added: ' : t === 'removed' ? 'Removed: ' : '')
</script>

<style scoped>
.td-path { margin: 0 0 4px; font-size: 12.5px; overflow-wrap: anywhere; }
.td-count { margin-left: 6px; color: var(--pf-muted); }
.td-lines { margin: 0; max-height: 320px; overflow: auto; max-width: 100%; padding: 4px 0; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); font-size: 12px; white-space: pre; color: var(--pf-text); }
.td-line { display: block; padding: 0 8px; }
.td-added { background: color-mix(in srgb, var(--pf-st-idle) 16%, var(--pf-bg)); }
.td-removed { background: color-mix(in srgb, var(--pf-st-error) 14%, var(--pf-bg)); }
.td-hunk { color: var(--pf-muted); }
.td-sign { display: inline-block; width: 1.4em; color: var(--pf-muted); }
.td-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
.td-note { margin: 4px 0; font-size: 12.5px; color: var(--pf-muted); }
</style>
