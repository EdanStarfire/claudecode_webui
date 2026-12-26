<template>
  <button class="popout-btn" type="button" data-testid="viewer-popout" @click.stop="$emit('click')" title="Open in a new tab" aria-label="Open in a new tab">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
      <polyline points="15 3 21 3 21 9"></polyline>
      <line x1="10" y1="14" x2="21" y2="3"></line>
    </svg>
  </button>
</template>

<script setup>
defineEmits(['click'])
</script>
