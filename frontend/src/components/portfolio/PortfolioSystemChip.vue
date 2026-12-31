<template>
  <span class="pf-system-chip" :class="{ 'pf-system-quiet': quietOnPhone }" title="System: the hidden summarizer, shown only while the debug view is on" data-testid="portfolio-system-chip">System</span>
</template>

<script setup>
// `quietOnPhone`: a session row keeps the chip for assistive tech only on a phone (its project row above carries the
// visible marker), so the name keeps the little width a phone row has.
defineProps({ quietOnPhone: { type: Boolean, default: false } })
</script>

<style scoped>
/* Issue #2723: the system marker; text plus an accent outline, never colour alone. */
.pf-system-chip {
  flex: none;
  padding: 0 6px;
  border: 1px solid var(--pf-accent);
  border-radius: 9px;
  font-size: 11px;
  font-weight: 600;
  line-height: 16px;
  color: var(--pf-accent);
  white-space: nowrap;
}
@media (max-width: 767.98px) {
  .pf-system-quiet {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    border: 0;
  }
}
</style>
