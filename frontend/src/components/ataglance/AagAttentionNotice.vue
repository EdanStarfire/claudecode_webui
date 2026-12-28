<template>
  <li v-if="store.attentionStatus === 'failed'" class="aag-notice" role="status" data-testid="aag-attention-failed">
    <span>{{ text }}</span>
    <button type="button" class="aag-btn" data-testid="aag-attention-retry" @click="store.loadAttention()">Retry</button>
  </li>
</template>

<script setup>
import { useAtAGlanceStore } from '@/stores/atAGlance'

// Issue #2633: shown inside a section list when the attention request failed; the lists themselves stay as the session data gives them.
defineProps({ text: { type: String, required: true } })
const store = useAtAGlanceStore()
</script>

<style>
.aag-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 4px; font-size: 12px; color: var(--pf-muted); }
</style>
