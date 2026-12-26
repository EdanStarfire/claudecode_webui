<template>
  <ul class="pf-vers" data-testid="resource-versions" :aria-label="`Versions of ${group?.title || group?.original_name || 'resource'}, newest first`">
    <li v-for="v in versions" :key="v.resource_id">
      <PortfolioResourceRow compact :resource="v" :group="group" :session-id="sessionId" :archive="archive" :read-only="readOnly" :show-add="showAdd" @add="(r) => $emit('add', r)" />
    </li>
  </ul>
</template>

<script setup>
import PortfolioResourceRow from './PortfolioResourceRow.vue'

// Issue #2593: the version history of a file, newest first (rows share the one resource row, `compact`).
defineProps({
  group: { type: Object, default: null },
  versions: { type: Array, required: true },
  sessionId: { type: String, required: true },
  archive: { type: Object, default: null },
  readOnly: { type: Boolean, default: false },
  showAdd: { type: Boolean, default: false },
})
defineEmits(['add'])
</script>

<style scoped>
.pf-vers { list-style: none; margin: 4px 0 0; padding: 0 0 0 10px; border-left: 2px solid var(--pf-line); display: flex; flex-direction: column; gap: 6px; }
</style>
