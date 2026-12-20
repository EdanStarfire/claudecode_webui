<template>
  <svg class="pf-track-defs" width="0" height="0" aria-hidden="true" focusable="false" data-testid="portfolio-track-defs">
    <defs>
      <!-- processing = solid bar (fill set on the rect) -->
      <!-- paused = diagonal hatch on the card colour -->
      <pattern id="pf-pat-paused" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="6" height="6" style="fill:var(--pf-card)" />
        <path d="M0 3H6" style="stroke:var(--pf-st-paused);stroke-width:2.5" />
      </pattern>
      <!-- error = cross-hatch (the 2 px top edge is a separate rect in the track) -->
      <pattern id="pf-pat-error" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="6" height="6" style="fill:var(--pf-card)" />
        <path d="M0 3H6M3 0V6" style="stroke:var(--pf-st-error);stroke-width:2" />
      </pattern>
    </defs>
  </svg>
</template>

<script setup>
// Issue #2436 (P4): the ONE place stint fill patterns are defined. Rendered once by PortfolioRows;
// every row's track references them by id. Colours come from tokens only (non-colour encoding of
// the status, AC19): solid / diagonal hatch / cross-hatch (+ top edge).
</script>

<style scoped>
.pf-track-defs { position: absolute; width: 0; height: 0; overflow: hidden; pointer-events: none; }
</style>
