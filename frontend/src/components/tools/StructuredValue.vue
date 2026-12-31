<template>
  <span v-if="kind === 'scalar'" class="sv-scalar" :class="{ 'sv-null': value === null }">{{ scalarText(value) }}</span>
  <span v-else-if="kind === 'empty'" class="sv-null">{{ Array.isArray(value) ? 'none' : 'empty' }}</span>
  <ul v-else-if="kind === 'scalars'" class="sv-list">
    <li v-for="(item, i) in value" :key="i" class="sv-scalar">{{ scalarText(item) }}</li>
  </ul>
  <ol v-else-if="kind === 'items'" class="sv-items">
    <li v-for="(item, i) in value" :key="i"><StructuredValue :value="item" :depth="depth + 1" /></li>
  </ol>
  <dl v-else-if="kind === 'object'" class="sv-fields" :class="{ 'sv-nested': depth > 0 }">
    <template v-for="(v, k) in value" :key="k">
      <dt>{{ fieldLabel(k) }}</dt>
      <dd><StructuredValue :value="v" :depth="depth + 1" /></dd>
    </template>
  </dl>
  <pre v-else class="sv-json">{{ prettyJson(value) }}</pre>
</template>

<script setup>
import { computed } from 'vue'
import { fieldLabel, prettyJson, scalarText, valueKind } from '@/utils/structuredOutput'

// Recursive renderer (resolved by file name). Every string is plain text, never markdown or HTML.
const props = defineProps({ value: { default: null }, depth: { type: Number, default: 0 } })
const kind = computed(() => valueKind(props.value, props.depth))
</script>

<style scoped>
.sv-scalar { white-space: pre-wrap; overflow-wrap: anywhere; }
.sv-null { color: var(--bs-secondary-color); font-style: italic; }
.sv-list, .sv-items { margin: 0; padding-left: 20px; }
.sv-items > li { margin-bottom: 4px; }
.sv-fields { margin: 0; display: grid; grid-template-columns: minmax(80px, max-content) minmax(0, 1fr); gap: 4px 12px; }
.sv-fields dt { font-weight: 600; color: var(--bs-secondary-color); }
.sv-fields dd { margin: 0; min-width: 0; }
.sv-nested { padding-left: 8px; border-left: 2px solid var(--bs-border-color); }
.sv-json { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
@media (max-width: 576px) {
  .sv-fields { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .sv-fields dd { margin-bottom: 6px; }
}
</style>
