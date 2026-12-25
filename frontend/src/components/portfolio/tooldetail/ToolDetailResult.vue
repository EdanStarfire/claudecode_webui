<template>
  <div class="td-result" data-testid="tool-detail-result">
    <p v-if="!result" class="td-note" data-testid="tool-detail-no-result">Result not available yet.</p>
    <template v-else>
      <template v-for="(b, i) in result.blocks" :key="i">
        <template v-if="b.type === 'image'">
          <img v-if="imageSrc(b)" :src="imageSrc(b)" class="td-img" alt="Tool result image" data-testid="tool-detail-image">
          <p v-else class="td-note" data-testid="tool-detail-image-hidden">Image not shown ({{ b.media_type || 'unknown type' }}, {{ sizeText(b.bytes) }}). Open the session at this call to see it.</p>
        </template>
        <template v-else>
          <pre class="td-pre" tabindex="0" role="region" aria-label="Tool output" :data-kind="b.type"><code>{{ shown(i, b.text) }}</code></pre>
          <button v-if="cutOf(b.text)" type="button" class="td-more" :aria-expanded="open[i] ? 'true' : 'false'" data-testid="tool-detail-more" @click="open[i] = !open[i]">{{ open[i] ? 'Show less' : 'Show more' }}</button>
          <p v-if="b.truncated" class="td-note" data-testid="tool-detail-truncated">
            Truncated: showing {{ b.text.length.toLocaleString() }} of {{ b.total_chars.toLocaleString() }} characters.
            <button type="button" class="td-link" @click="$emit('open-session')">Open in session at this call</button>
          </p>
        </template>
      </template>
    </template>
  </div>
</template>

<script setup>
import { reactive } from 'vue'
import { displayCap } from '@/utils/portfolioToolDetail'

// Issue #2563: the blocks of a detail `result` as plain text. Text / JSON go into <pre> through interpolation only; an image is
// shown only for a raster media type the API sent inline, everything else is a note. Long text collapses (Show more).
defineProps({ result: { type: Object, default: null } })
defineEmits(['open-session'])
const open = reactive({})
const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const cutOf = (t) => displayCap(t).cut
const shown = (i, t) => (open[i] ? t : displayCap(t).text)
const imageSrc = (b) => (b.data && RASTER.has(b.media_type) && /^[A-Za-z0-9+/=\s]+$/.test(b.data) ? `data:${b.media_type};base64,${b.data}` : null)
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((n || 0) / 1024))} KB`)
</script>

<style scoped>
.td-pre { margin: 4px 0; max-height: 280px; overflow: auto; max-width: 100%; padding: 6px 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); color: var(--pf-text); font-size: 12px; white-space: pre; tab-size: 2; }
.td-note { margin: 4px 0; font-size: 12.5px; color: var(--pf-muted); overflow-wrap: anywhere; }
.td-img { display: block; max-width: 240px; max-height: 240px; margin: 4px 0; border: 1px solid var(--pf-line); border-radius: 4px; }
.td-more, .td-link { padding: 0; border: 0; background: none; color: var(--pf-accent); text-decoration: underline; font-size: 12.5px; cursor: pointer; }
.td-more { display: block; margin: 2px 0; }
@media (pointer: coarse) { .td-more, .td-link { min-height: 44px; } }
</style>
