<template>
  <div class="option-list" role="radiogroup" :aria-label="label">
    <label
      v-for="opt in options"
      :key="opt.value"
      class="option-row"
      :class="{ active: isActive(opt.value), 'active-default': isActiveDefault(opt.value), disabled }"
    >
      <input
        type="radio"
        class="option-radio"
        :name="groupName"
        :value="opt.value"
        :checked="isActive(opt.value)"
        :disabled="disabled"
        :data-testid="`option-${opt.value}`"
        @change="$emit('update:value', opt.value)"
      />
      <span class="option-text">
        <span class="option-label">{{ opt.label }}</span>
        <span class="option-line">{{ opt.description }}</span>
      </span>
    </label>
  </div>
</template>

<script setup>
import { computed } from 'vue'

// One radio row per option with a single line of explanation each (issue #2745).
const props = defineProps({
  value: { type: String, default: null },
  disabled: { type: Boolean, default: false },
  options: { type: Array, default: () => [] },
  defaultValue: { type: String, default: null },
  label: { type: String, default: '' },
})

defineEmits(['update:value'])

const groupName = `option-list-${Math.random().toString(36).slice(2, 9)}`
const explicit = computed(() => props.value !== null && props.value !== undefined && props.value !== '')
const isActive = (v) => (explicit.value ? props.value === v : props.defaultValue === v)
const isActiveDefault = (v) => !explicit.value && props.defaultValue === v
</script>

<style scoped>
.option-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.option-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  cursor: pointer;
  margin: 0;
}

.option-row.active {
  border-color: var(--bs-primary);
  background: color-mix(in srgb, var(--bs-primary) 10%, transparent);
}

.option-row.active-default {
  border-style: dashed;
}

.option-row.disabled {
  cursor: not-allowed;
}

.option-radio {
  margin-top: 3px;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
}

.option-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.option-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--bs-emphasis-color);
}

.option-line {
  font-size: 12px;
  color: var(--bs-secondary-color);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.option-row:focus-within {
  outline: 2px solid var(--bs-primary);
  outline-offset: 1px;
}
</style>
