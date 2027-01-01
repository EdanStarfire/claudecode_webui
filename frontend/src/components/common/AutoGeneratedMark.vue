<template>
  <span
    class="agm"
    :class="{ 'agm-on': shown, 'agm-icon': iconOnly, 'agm-touch': focusable }"
    role="img"
    :aria-label="label"
    :tabindex="focusable ? 0 : null"
    data-testid="auto-generated-mark"
    @mouseenter="show"
    @mouseleave="hide"
    @focus="show"
    @blur="hide"
    @keydown.esc="hide"
  >
    <span class="agm-dot" aria-hidden="true">✦</span><span class="agm-word" aria-hidden="true">Auto</span>
    <span v-if="shown" class="agm-tip" role="tooltip" :style="pos" data-testid="auto-generated-tip">
      <b>{{ AUTO_LABEL }}</b>
      <template v-if="rule"><br>Rule-based headline: {{ rule }}</template>
    </span>
  </span>
</template>

<script setup>
import { computed, ref } from 'vue'
import { AUTO_LABEL, autoMarkText } from '@/utils/summaryHeadline'

// Small mark next to a summary headline: a name for assistive tech and a tooltip that also gives the rule-based headline.
// The tooltip is fixed-positioned and clamped into the viewport, so it is never clipped by a scrolling list and never adds
// page width. `focusable` is false inside a button (no nested tab stops, no touch hit area). `iconOnly` drops the word wherever the mark shares a line with a headline (the accessible name stays).
const props = defineProps({ rule: { type: String, default: '' }, focusable: { type: Boolean, default: true }, iconOnly: { type: Boolean, default: false } })
const label = computed(() => autoMarkText(props.rule))
const shown = ref(false)
const pos = ref({})
const TIP_W = 260
function show(event) {
  const r = event?.currentTarget?.getBoundingClientRect?.()
  const vw = typeof window === 'undefined' ? 1024 : window.innerWidth
  const width = Math.min(TIP_W, vw - 16)
  const left = r ? Math.max(8, Math.min(r.left, vw - width - 8)) : 8
  pos.value = { left: `${left}px`, top: `${(r?.bottom ?? 0) + 6}px`, width: `${width}px` }
  shown.value = true
}
const hide = () => { shown.value = false }
</script>

<style scoped>
.agm { display: inline-flex; align-items: center; gap: 3px; flex: none; margin-right: 6px; padding: 0 5px; border: 1px solid var(--pf-line); border-radius: 9px; font-size: 10.5px; line-height: 16px; color: var(--pf-muted); background: var(--pf-panel); vertical-align: baseline; cursor: help; white-space: nowrap; }
.agm:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.agm-tip { position: fixed; z-index: 1100; padding: 6px 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12px; line-height: 1.35; font-weight: 400; white-space: normal; overflow-wrap: anywhere; box-shadow: 0 2px 8px color-mix(in srgb, var(--pf-text) 25%, transparent); cursor: default; }
/* icon only: no word, no empty gap */
.agm-icon .agm-word { display: none; }
.agm-icon { padding: 0 4px; }
/* a coarse pointer gets the 44 px target from a transparent hit area; the visible mark stays small (the padding box is 16 px tall, about 19 px wide) */
@media (pointer: coarse) {
  .agm-touch { position: relative; }
  .agm-touch::before { content: ''; position: absolute; inset: -14px -6px; }
  .agm-icon.agm-touch::before { inset: -14px -13px; }
}
</style>
