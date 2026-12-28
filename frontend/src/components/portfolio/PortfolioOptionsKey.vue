<template>
  <section class="pf-opt-section" aria-labelledby="pf-opt-key-h" data-testid="portfolio-options-key">
    <h3 v-if="!compact" id="pf-opt-key-h" class="pf-opt-h">Key</h3>
    <component :is="compact ? 'details' : 'div'" class="pf-opt-keybody">
    <summary v-if="compact" id="pf-opt-key-h" class="pf-opt-sum" data-testid="portfolio-key-summary">Key</summary>
    <ul class="pf-key-list">
      <li v-for="k in STATUS_KEY" :key="k.key"><PortfolioStatusDot :status="k.status" :unread="k.unread" aria-hidden="true" /> <span>{{ k.text }}</span></li>
    </ul>
    <p class="pf-key-note" data-testid="portfolio-key-quiet">
      Quiet over 5 days shares the idle ring: quiet means idle with no activity for 5 days or more; plain idle
      means active within the last 5 days. The Idle filter shows every idle ring, quiet or not (and counts it).
    </p>
    <ul class="pf-key-list">
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><rect width="28" height="12" style="fill:var(--pf-st-processing)" /></svg>
        <span>Processing stint: solid</span>
      </li>
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><rect width="28" height="12" fill="url(#pf-pat-paused)" /></svg>
        <span>Paused on you: diagonal hatch</span>
      </li>
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><rect width="28" height="12" fill="url(#pf-pat-error)" /></svg>
        <span>Error: cross-hatch</span>
      </li>
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><line x1="14" y1="0" x2="14" y2="12" style="stroke:var(--pf-now)" stroke-width="2" /></svg>
        <span>Now line</span>
      </li>
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><line x1="0" y1="6" x2="28" y2="6" style="stroke:var(--pf-muted)" stroke-width="2" stroke-linecap="round" stroke-dasharray="0.1 4" /></svg>
        <span>Dotted line: no history recorded for the session</span>
      </li>
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><line x1="0" y1="6" x2="28" y2="6" style="stroke:var(--pf-muted)" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.6" /></svg>
        <span>Dashed tail: quiet since the last activity</span>
      </li>
      <li>
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><rect width="28" height="12" style="fill:var(--pf-run-past)" /></svg>
        <span>Earlier runs: muted bar before the current run (click a part to show its stints)</span>
      </li>
      <li data-testid="portfolio-key-reset">
        <svg class="pf-key-sw" viewBox="0 0 28 12" aria-hidden="true"><line x1="14" y1="3" x2="14" y2="12" style="stroke:var(--pf-run-tick)" stroke-width="2" /><path d="M14 0L16.5 2.5L14 5L11.5 2.5Z" style="fill:var(--pf-run-tick)" /></svg>
        <span>Reset by you: tick with a diamond, starts a new run. A short plain tick is an automatic reset (queue or schedule), no new run</span>
      </li>
    </ul>
    <p class="pf-key-note">Drag to pan, Ctrl + scroll to zoom, arrow keys and + − on the timeline.</p>
    </component>
  </section>
</template>

<script setup>
import { displayStatus } from '@/utils/portfolioStatus'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'
import PortfolioStatusDot from './PortfolioStatusDot.vue'

// Issue #2439: the legend. Shapes come from PortfolioStatusDot; the stint patterns are the ids defined
// once in PortfolioTrackDefs (rendered with the rows, which is also the only time the bar shows).
// Issue #2612: on phones the legend is a collapsed disclosure.
const compact = usePortfolioCompact()
const st = (state, p = false) => displayStatus({ state, is_processing: p })
const STATUS_KEY = [
  { key: 'processing', status: st('active', true), unread: false, text: 'Processing: filled circle' },
  { key: 'paused', status: st('paused'), unread: false, text: 'Paused on you: half-filled circle' },
  { key: 'error', status: st('error'), unread: false, text: 'Error: triangle' },
  { key: 'idle', status: st('active'), unread: false, text: 'Idle (and quiet): hollow ring' },
  { key: 'stopped', status: st('stopped'), unread: false, text: 'Stopped: square' },
  { key: 'unread', status: st('active'), unread: true, text: 'Unread: ring around the shape' },
]

</script>
