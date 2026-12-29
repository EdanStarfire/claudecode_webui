<template>
  <component
    :is="href ? 'a' : 'button'"
    class="pf-icb"
    :class="{ 'pf-icb-danger': danger, 'pf-icb-primary': primary }"
    :type="href ? undefined : 'button'"
    :href="href || undefined"
    :download="href ? '' : undefined"
    :target="href && external ? '_blank' : undefined"
    :rel="href && external ? 'noopener noreferrer' : undefined"
    :title="tooltip || label"
    :aria-label="label"
    :disabled="disabled || undefined"
    @click="$emit('click', $event)"
  >
    <svg viewBox="0 0 24 24" aria-hidden="true"><path v-for="(d, i) in paths" :key="i" :d="d" /></svg>
    <slot />
  </component>
</template>

<script setup>
import { computed } from 'vue'
import { PORTFOLIO_ICONS } from '@/utils/portfolioIcons'

// Issue #2593: the one compact icon action of resource and link rows (tray, per-turn blocks, viewer). The name is
// always the accessible name and the tooltip; a link-shaped one (`href`) renders an anchor (download / open); `tooltip` overrides the title only.
const props = defineProps({
  icon: { type: String, required: true },
  label: { type: String, required: true },
  href: { type: String, default: '' },
  external: { type: Boolean, default: false },
  tooltip: { type: String, default: '' },
  danger: { type: Boolean, default: false },
  primary: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
})
defineEmits(['click'])
const paths = computed(() => PORTFOLIO_ICONS[props.icon] || [])
</script>

<style scoped>
.pf-icb { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); padding: 0; border: 1px solid var(--pf-line); border-radius: var(--hdr-btn-radius, 6px); background: var(--pf-card); color: var(--pf-text); font-size: 12px; text-decoration: none; cursor: pointer; }
.pf-icb svg { display: block; width: var(--hdr-icon-size, 16px); height: var(--hdr-icon-size, 16px); fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.pf-icb:hover { background: var(--pf-accent-soft); }
.pf-icb:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-icb[aria-expanded='true'] { background: var(--pf-accent-soft); border-color: var(--pf-accent); }
.pf-icb-primary, .pf-icb-primary:hover { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); }
.pf-icb:disabled { opacity: 0.4; cursor: default; }
.pf-icb-danger { border-color: var(--pf-st-error); color: var(--pf-st-error); padding: 0 8px; font-weight: 700; }
/* touch targets reach 44 px through a transparent hit area; the visual box keeps its size */
@media (pointer: coarse) {
  .pf-icb::before { content: ''; position: absolute; left: 50%; top: 50%; width: max(100%, 44px); height: 44px; transform: translate(-50%, -50%); }
}
</style>
