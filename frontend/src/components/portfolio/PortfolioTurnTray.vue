<template>
  <div v-if="resources + links > 0" class="pf-tray-row" role="toolbar" aria-label="Session resources and links" data-testid="turn-tray">
    <button
      v-if="resources > 0"
      ref="resBtn" type="button" class="pf-tray-btn" :class="{ 'pf-tray-on': open === 'resources' }" data-testid="tray-resources"
      aria-haspopup="dialog" :aria-expanded="open === 'resources' ? 'true' : 'false'" :aria-controls="open === 'resources' ? dialogId : null"
      :aria-label="`Resources, ${resources} ${resources === 1 ? 'item' : 'items'}`"
      @click="$emit('update:open', open === 'resources' ? null : 'resources')"
    >Resources <span class="pf-tray-n">{{ resources }}</span></button>
    <button
      v-if="links > 0"
      ref="lnkBtn" type="button" class="pf-tray-btn" :class="{ 'pf-tray-on': open === 'links' }" data-testid="tray-links"
      aria-haspopup="dialog" :aria-expanded="open === 'links' ? 'true' : 'false'" :aria-controls="open === 'links' ? dialogId : null"
      :aria-label="`Links, ${links} ${links === 1 ? 'item' : 'items'}`"
      @click="$emit('update:open', open === 'links' ? null : 'links')"
    >Links <span class="pf-tray-n">{{ links }}</span></button>
  </div>
</template>

<script setup>
import { ref } from 'vue'

// Issue #2593: the button row under the header ("Resources N" / "Links N", each only when it has items). The dropdown
// itself is PortfolioTrayDropdown, mounted by the panel inside the body wrapper so it never covers the header or the reply bar.
defineProps({
  resources: { type: Number, default: 0 },
  links: { type: Number, default: 0 },
  open: { type: String, default: null },
  dialogId: { type: String, default: 'pf-tray-dialog' },
})
defineEmits(['update:open'])
const resBtn = ref(null)
const lnkBtn = ref(null)
defineExpose({ focusButton: (kind) => (kind === 'links' ? lnkBtn.value : resBtn.value)?.focus({ preventScroll: true }) })
</script>

<style scoped>
.pf-tray-row { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 14px; border-bottom: 1px solid var(--pf-line); background: var(--pf-panel); }
.pf-tray-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 0 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; cursor: pointer; }
.pf-tray-btn:hover { background: var(--pf-accent-soft); }
.pf-tray-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-tray-on { background: var(--pf-accent-soft); border-color: var(--pf-accent); }
.pf-tray-n { padding: 0 6px; border-radius: 9px; background: var(--pf-panel); border: 1px solid var(--pf-line); font-size: 11.5px; font-weight: 700; }
@media (max-width: 599.98px) { .pf-tray-row { padding: 6px 10px; } }
@media (pointer: coarse) { .pf-tray-btn { min-height: 44px; } }
</style>
