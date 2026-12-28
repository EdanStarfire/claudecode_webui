<template>
  <div class="aag-undo-wrap" role="status" aria-live="polite" aria-atomic="true">
    <div v-if="actions.undo.value" class="aag-undo" data-testid="aag-undo-bar">
      <span class="aag-undo-text">{{ actions.undo.value.text }}</span>
      <button type="button" class="aag-btn aag-btn-primary" data-testid="aag-undo" @click="actions.undoLast()">Undo</button>
      <button type="button" class="aag-btn" aria-label="Dismiss" data-testid="aag-undo-dismiss" @click="actions.dismissUndo()">Dismiss</button>
    </div>
  </div>
</template>

<script setup>
import { useAtAGlanceActions } from '@/composables/useAtAGlance'

// Issue #2632: the one Undo of the last Mark read / Mark all read (restores "unread"); a new mark replaces it.
const actions = useAtAGlanceActions()
</script>
