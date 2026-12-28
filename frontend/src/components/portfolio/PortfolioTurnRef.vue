<template>
  <span class="pf-tref" :data-testid="testid">
    <span class="pf-tref-lead" aria-hidden="true">{{ lead }}</span>
    <button type="button" class="pf-tref-chip" :aria-label="`${lead} turn ${turn}, go to it`" @click="$emit('jump', turn)">turn {{ turn }} ›</button>
  </span>
</template>

<script setup>
// Issue #2614: "Continued in [turn N ›]": the words are plain text, the chip names and links the turn. One component for the header and
// the body notes so the phrase cannot drift.
defineProps({
  lead: { type: String, required: true },
  turn: { type: Number, required: true },
  testid: { type: String, default: null },
})
defineEmits(['jump'])
</script>

<style scoped>
.pf-tref { display: inline-flex; align-items: baseline; gap: 4px; white-space: nowrap; }
.pf-tref-chip { position: relative; margin: 0; padding: 0 5px; border: 1px solid var(--pf-accent); border-radius: 4px; background: var(--pf-card); color: var(--pf-accent); font: inherit; font-weight: 600; line-height: 1.2; cursor: pointer; }
.pf-tref-chip:hover { background: var(--pf-accent-soft); }
.pf-tref-chip:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
/* inline chip: height follows the surrounding text line (issue #2614 owner feedback); issue #2549: on a coarse pointer the hit area grows to 44 px through a transparent ::before without growing the row */
@media (pointer: coarse) { .pf-tref-chip::before { content: ''; position: absolute; inset: -14px -6px; } }
</style>
