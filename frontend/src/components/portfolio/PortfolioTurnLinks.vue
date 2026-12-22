<template>
  <section aria-labelledby="pf-lnk-h" data-testid="turn-links">
    <h4 id="pf-lnk-h">Links registered · {{ links.length }}</h4>
    <ul class="pf-list">
      <li v-for="(l, i) in links" :key="i" class="pf-lnk">
        <b>{{ l.label }}</b>
        <a v-if="safeHttpUrl(l.url)" :href="safeHttpUrl(l.url)" target="_blank" rel="noopener noreferrer">{{ l.url }}</a>
        <span v-else class="pf-plain">{{ l.url }}</span>
      </li>
    </ul>
  </section>
</template>

<script setup>
import { safeHttpUrl } from '@/utils/portfolioTurns'

// Issue #2460: links the agent registered during the turn (label + URL, registration order). Only http(s) URLs are links.
defineProps({ links: { type: Array, required: true } })
</script>

<style scoped>
h4 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
.pf-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.pf-lnk { display: flex; flex-wrap: wrap; gap: 2px 10px; align-items: baseline; border: 1px solid var(--pf-line); border-radius: 6px; padding: 7px 10px; background: var(--pf-card); }
.pf-lnk b { min-width: 0; overflow-wrap: anywhere; }
.pf-lnk a { color: var(--pf-accent); overflow-wrap: anywhere; font-size: 12.5px; }
.pf-plain { overflow-wrap: anywhere; font-size: 12.5px; color: var(--pf-muted); }
</style>
