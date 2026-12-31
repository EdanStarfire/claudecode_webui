<template>
  <div class="so-block" data-testid="structured-output">
    <div class="so-head">
      <span class="so-title">{{ title }}</span>
      <div class="so-toggle" role="group" aria-label="Structured result view">
        <button type="button" :class="{ active: !raw }" :aria-pressed="!raw ? 'true' : 'false'" data-testid="structured-output-fields" @click="raw = false">Fields</button>
        <button type="button" :class="{ active: raw }" :aria-pressed="raw ? 'true' : 'false'" data-testid="structured-output-raw" @click="raw = true">Raw JSON</button>
      </div>
    </div>
    <pre v-if="raw" class="so-raw" data-testid="structured-output-json">{{ prettyJson(value) }}</pre>
    <div v-else class="so-body" data-testid="structured-output-body"><StructuredValue :value="value" /></div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import StructuredValue from './StructuredValue.vue'
import { prettyJson } from '@/utils/structuredOutput'

// Issue #2722: a structured result (the StructuredOutput call's input, or a turn's stored result)
// as labelled fields, with the raw JSON one click away.
defineProps({ value: { default: null }, title: { type: String, default: 'Structured result' } })
const raw = ref(false)
</script>

<style scoped>
.so-block { border: 1px solid var(--bs-border-color); border-radius: 6px; background: var(--bs-body-bg); color: var(--bs-body-color); padding: 8px 10px; min-width: 0; }
.so-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.so-title { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--bs-secondary-color); }
.so-toggle { display: inline-flex; border: 1px solid var(--bs-border-color); border-radius: 6px; overflow: hidden; }
.so-toggle button { background: transparent; border: 0; color: var(--bs-body-color); padding: 3px 10px; font-size: 12px; min-height: 28px; cursor: pointer; }
.so-toggle button + button { border-left: 1px solid var(--bs-border-color); }
.so-toggle button.active { background: var(--bs-secondary-bg); font-weight: 600; }
.so-raw { margin: 0; padding: 8px; max-height: 360px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bs-secondary-bg); border-radius: 4px; font-size: 12px; }
.so-body { min-width: 0; overflow-wrap: anywhere; }
@media (pointer: coarse) {
  .so-toggle button { min-height: 44px; min-width: 44px; }
}
</style>
