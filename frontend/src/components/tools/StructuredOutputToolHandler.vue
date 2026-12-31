<template>
  <div class="structured-output-tool-handler">
    <StructuredOutputBlock :value="toolCall.input ?? {}" />
    <div v-if="toolCall.result?.is_error || toolCall.result?.success === false" class="tool-error" style="padding: var(--tool-padding, 6px 8px);">
      ❗ {{ toolCall.result.error || 'The structured result was rejected' }}
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import StructuredOutputBlock from './StructuredOutputBlock.vue'

// Issue #2722: the CLI's StructuredOutput call, shown as labelled fields (raw JSON on request).
const props = defineProps({ toolCall: { type: Object, required: true } })

const summary = computed(() => 'Structured result')
const params = computed(() => props.toolCall.input ?? {})
const result = computed(() => props.toolCall.result || null)

defineExpose({ summary, params, result })
</script>

<style scoped>
.structured-output-tool-handler { font-size: var(--tool-font-size, 13px); }
</style>
