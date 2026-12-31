<template>
  <div class="json-textarea">
    <textarea
      class="form-control form-control-sm json-textarea-input"
      :class="{ 'is-invalid': !!error }"
      :value="text"
      :disabled="disabled"
      :placeholder="placeholder"
      :rows="rows"
      spellcheck="false"
      data-testid="json-textarea"
      @input="onInput($event.target.value)"
    ></textarea>
    <div v-if="error" class="json-textarea-error" role="alert" data-testid="json-textarea-error">{{ error }}</div>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue'

// Issue #2722: an object-valued setting edited as JSON text. A valid object is emitted as an object,
// blank as null; invalid text is not emitted (the previous value stays) and is flagged here.
const props = defineProps({
  value: { type: Object, default: null },
  disabled: { type: Boolean, default: false },
  placeholder: { type: String, default: '' },
  rows: { type: Number, default: 8 },
})
const emit = defineEmits(['update:value'])

const pretty = (v) => (v ? JSON.stringify(v, null, 2) : '')
const text = ref(pretty(props.value))
const error = ref('')

function parseText(raw) {
  if (!raw.trim()) return { value: null }
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'Must be a JSON object.' }
    return { value: parsed }
  } catch (e) {
    return { error: `Invalid JSON: ${e.message}` }
  }
}

function onInput(raw) {
  text.value = raw
  const res = parseText(raw)
  error.value = res.error || ''
  if (!res.error) emit('update:value', res.value)
}

// An outside change (reset to inherited, another tier loaded) replaces the text; our own emit does not.
watch(() => props.value, (v) => {
  const res = parseText(text.value)
  if (res.error ? v !== null : JSON.stringify(res.value) !== JSON.stringify(v)) {
    text.value = pretty(v)
    error.value = ''
  }
})
</script>

<style scoped>
.json-textarea-input { font-family: var(--bs-font-monospace, monospace); font-size: 12px; }
.json-textarea-error { margin-top: 4px; font-size: 12px; color: var(--bs-danger-text-emphasis, var(--bs-danger)); }
</style>
