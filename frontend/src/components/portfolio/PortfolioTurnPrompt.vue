<template>
  <section class="pf-wait" role="region" :aria-label="total > 1 ? `Waiting on you, ${position + 1} of ${total}` : 'Waiting on you'" data-testid="turn-prompt">
    <h4 ref="headingEl" tabindex="-1" data-testid="turn-prompt-heading"><PortfolioStatusDot :status="visual" /> {{ prompt.heading }}<span v-if="total > 1" class="pf-pos" data-testid="turn-prompt-pos"> · {{ position + 1 }} of {{ total }}</span></h4>
    <template v-if="prompt.kind === 'permission'">
      <pre v-if="prompt.command" tabindex="0" role="region" data-no-step :aria-label="`Full ${prompt.tool || 'tool'} input`"><code>{{ prompt.command }}</code></pre>
      <p v-if="prompt.inputTruncated" class="pf-why" data-testid="turn-truncated">{{ prompt.command ? 'Only the start of the input is shown. ' : '' }}Input too large to review here.</p>
      <p v-if="prompt.why" class="pf-why"><b>Why:</b> {{ prompt.why }}</p>
    </template>
    <template v-else-if="prompt.kind === 'question'">
      <div v-for="(q, qi) in prompt.questions" :key="qi" class="pf-q">
        <p class="pf-qt">{{ q.question }}</p>
        <ul v-if="q.options?.length && !answering" class="pf-opts" role="list">
          <li v-for="(o, i) in q.options" :key="i" class="pf-opt"><b>{{ i + 1 }}. {{ o.label }}</b><span v-if="o.description">{{ o.description }}</span></li>
        </ul>
      </div>
    </template>
    <p v-else-if="prompt.text" class="pf-qt">{{ prompt.text }}</p>
    <slot name="answer"><p class="pf-ro">Read-only here: answer from the session (header button “Open session at the start of this turn”).</p></slot>
  </section>
</template>

<script setup>
import { ref } from 'vue'
import PortfolioStatusDot from './PortfolioStatusDot.vue'
import { turnVisual } from '@/utils/portfolioTurns'

// Issue #2460: the Waiting-on-you pane: the full command / question and options as plain text. Issue #2461 (P12): the
// answer controls arrive through the `answer` slot; without one the pane stays read-only.
defineProps({
  prompt: { type: Object, required: true },
  position: { type: Number, default: 0 },
  total: { type: Number, default: 1 },
  // the option list is shown by the answer controls themselves (no duplicate read-only copy)
  answering: { type: Boolean, default: false },
})
const headingEl = ref(null)
// issue #2544: `focusHeading({scroll: false})` moves focus without scrolling (the panel scrolls only when the block is not visible)
defineExpose({ focusHeading: (opts) => headingEl.value?.focus(opts?.scroll === false ? { preventScroll: true } : undefined) })
const visual = turnVisual('waiting_on_you')
</script>

<style scoped>
.pf-wait { border: 2px solid var(--pf-st-paused); border-radius: 8px; padding: 10px 12px; background: var(--pf-panel); }
h4 { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; font-size: 13px; color: var(--pf-text); }
pre { margin: 6px 0; max-height: 220px; overflow: auto; padding: 8px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); font-size: 12.5px; white-space: pre; tab-size: 2; color: var(--pf-text); }
.pf-why { color: var(--pf-muted); margin: 4px 0; overflow-wrap: anywhere; }
.pf-qt { margin: 4px 0; font-weight: 600; overflow-wrap: anywhere; }
.pf-opts { list-style: none; margin: 8px 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.pf-opt { padding: 7px 10px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); }
.pf-opt b, .pf-opt span { display: block; overflow-wrap: anywhere; }
.pf-opt span { color: var(--pf-muted); font-size: 12.5px; }
.pf-pos { color: var(--pf-muted); font-weight: 400; }
h4:focus { outline: 0; }
h4:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-ro { font-size: 12px; color: var(--pf-muted); margin: 6px 0 0; }
</style>
