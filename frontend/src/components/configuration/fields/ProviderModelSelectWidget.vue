<template>
  <select
    class="form-select form-select-sm"
    :value="value || ''"
    :disabled="disabled || !providerId"
    @change="handleChange"
  >
    <option value="" :disabled="!!providerId && models.length > 0">
      {{ placeholderLabel }}
    </option>
    <option
      v-for="{ model, favorite } in sortedModels"
      :key="model.id"
      :value="model.id"
      :title="model.litellm_model"
    >
      {{ favorite ? '★ ' : '' }}{{ model.id }}
    </option>
    <!-- Selected value no longer in this provider's models: keep it visible -->
    <option v-if="isUnknown" :value="value" disabled>(unknown) {{ value }}</option>
  </select>
</template>

<script setup>
import { computed, onMounted } from 'vue'
import { useProviderCatalogStore } from '@/stores/providerCatalog'

const props = defineProps({
  value: { type: String, default: null },
  providerId: { type: String, default: null },
  disabled: { type: Boolean, default: false },
})

const emit = defineEmits(['update:value'])

const store = useProviderCatalogStore()

const sortedModels = computed(() => store.sortedModelsForEntry(props.providerId))
const models = computed(() => sortedModels.value.map(x => x.model))

const isUnknown = computed(() =>
  !!props.value && !!props.providerId && store.loaded &&
  !models.value.some(m => m.id === props.value))

const placeholderLabel = computed(() => {
  if (!props.providerId) return 'Select a Provider first'
  if (models.value.length === 0) return 'No models exposed by this provider'
  return 'Select model...'
})

function handleChange(event) {
  emit('update:value', event.target.value || null)
}

onMounted(() => {
  store.fetchIfEmpty()
})
</script>
