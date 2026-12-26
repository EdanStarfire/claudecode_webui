<template>
  <div class="pf-lrow" data-testid="link-row">
    <div class="pf-lrow-main">
      <a v-if="href" class="pf-lrow-name" :href="href" target="_blank" rel="noopener noreferrer" :title="link.url" data-testid="link-open-name">{{ link.label }}</a>
      <span v-else class="pf-lrow-name pf-lrow-plain">{{ link.label }}</span>
      <span class="pf-lrow-url">{{ link.url }}</span>
    </div>
    <span class="pf-lrow-btns" role="group" :aria-label="`Actions for ${link.label}`">
      <PortfolioIconButton v-if="href" icon="out" :label="`Open ${link.label}`" :href="href" external data-testid="link-open" />
      <PortfolioIconButton icon="copy" :label="copied ? `Copied ${link.label} URL` : `Copy ${link.label} URL`" data-testid="link-copy" @click="copy" />
      <PortfolioDeleteButton v-if="!readOnly" :name="link.label" @delete="$emit('delete', link)" />
    </span>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import PortfolioIconButton from './PortfolioIconButton.vue'
import PortfolioDeleteButton from './PortfolioDeleteButton.vue'
import { safeHttpUrl } from '@/utils/portfolioTurns'

// Issue #2593: THE link row (tray and per-turn block). Only http(s) URLs are links; anything else is plain text.
const props = defineProps({ link: { type: Object, required: true }, readOnly: { type: Boolean, default: false } })
defineEmits(['delete'])
const href = computed(() => safeHttpUrl(props.link.url))
const copied = ref(false)
let timer = null
async function copy() {
  try { await navigator.clipboard.writeText(props.link.url) } catch { return }
  copied.value = true
  clearTimeout(timer)
  timer = setTimeout(() => { copied.value = false }, 2000)
}
onBeforeUnmount(() => clearTimeout(timer))
</script>

<style scoped>
.pf-lrow { min-width: 0; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); padding: 7px 10px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; }
.pf-lrow-main { display: flex; flex-direction: column; min-width: 0; flex: 1 1 12rem; }
.pf-lrow-name { font-weight: 700; font-size: 13.5px; color: var(--pf-accent); overflow-wrap: anywhere; }
.pf-lrow-plain { color: var(--pf-text); }
.pf-lrow-url { color: var(--pf-muted); font-size: 12px; overflow-wrap: anywhere; }
.pf-lrow-btns { display: inline-flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
@media (max-width: 599.98px) { .pf-lrow-btns { margin-left: 0; width: 100%; } }
</style>
