<template>
  <div class="aag-fu-disclosure" :data-testid="`aag-disclosure-${name}`">
    <button type="button" class="aag-btn aag-fu-disclose-btn" :aria-expanded="open" :aria-controls="id" data-testid="aag-disclose" @click="open = !open">
      {{ title }} ({{ count }})
    </button>
    <ul v-show="open" :id="id" class="aag-list"><slot /></ul>
  </div>
</template>

<script setup>
import { ref } from 'vue'

// Issue #2636: a closed-by-default list under a section ("Snoozed", "Not due yet", "Ignored but updated"); only rendered with items.
defineProps({ name: { type: String, required: true }, title: { type: String, required: true }, count: { type: Number, required: true } })
const open = ref(false)
const id = `aag-disc-${Math.random().toString(36).slice(2, 8)}`
</script>

<style>
.aag-fu-disclosure { margin-top: 8px; border-top: 1px solid var(--pf-line); padding-top: 8px; }
.aag-fu-disclose-btn { border: 0; padding-left: 0; font-weight: 600; }
</style>
