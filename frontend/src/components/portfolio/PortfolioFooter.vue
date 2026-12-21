<template>
  <footer class="pf-footer" data-testid="portfolio-footer">
    Portfolio · {{ plural(total, 'session') }} · {{ processing }} processing
  </footer>
</template>

<script setup>
// Issue #2428: footer counts for the current scope (live, from the existing stores).
import { plural } from '@/utils/portfolioPlural'

defineProps({
  total: { type: Number, default: 0 },
  processing: { type: Number, default: 0 },
})
</script>

<style scoped>
.pf-footer {
  grid-area: footer;
  min-height: 24px;
  display: flex;
  align-items: center;
  padding: 0 12px;
  font-size: 12px;
  color: var(--pf-muted);
  background: var(--pf-header);
  border-top: 1px solid var(--pf-line);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
