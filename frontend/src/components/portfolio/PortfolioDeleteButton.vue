<template>
  <span class="pf-del">
    <PortfolioIconButton
      icon="trash"
      :danger="armed"
      :label="armed ? `Press again to delete ${name}` : `Delete ${name}`"
      data-testid="row-delete"
      @click="onClick"
      @blur="disarm"
    >
      <span v-if="armed" class="pf-del-q">Delete?</span>
    </PortfolioIconButton>
    <span class="pf-sr" role="status" aria-live="assertive">{{ armed ? `Press again to delete ${name}. Escape cancels.` : '' }}</span>
  </span>
</template>

<script setup>
import { onBeforeUnmount, ref } from 'vue'
import PortfolioIconButton from './PortfolioIconButton.vue'
import { ESC_PRIORITY, usePortfolioEscLayer } from '@/composables/usePortfolioEsc'

// Issue #2593: two-click delete. The first click arms it (red "Delete?" state, announced), the second confirms; it
// disarms after 5 s, on blur and on Escape (Esc cancels only the confirm: the next Esc closes the layer below).
defineProps({ name: { type: String, required: true } })
const emit = defineEmits(['delete'])
const ARM_MS = 5000
const armed = ref(false)
let timer = null
const disarm = () => { armed.value = false; clearTimeout(timer); timer = null }
function onClick() {
  if (!armed.value) {
    armed.value = true
    timer = setTimeout(disarm, ARM_MS)
    return
  }
  disarm()
  emit('delete')
}
usePortfolioEscLayer({ id: `rowConfirm:${Math.random().toString(36).slice(2)}`, priority: ESC_PRIORITY.rowConfirm, isOpen: () => armed.value, close: disarm })
onBeforeUnmount(disarm)
</script>

<style scoped>
.pf-del { display: inline-flex; }
.pf-del-q { font-size: 12px; }
.pf-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
