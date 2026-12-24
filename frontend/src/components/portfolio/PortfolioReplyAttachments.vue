<template>
  <ul class="pf-att" data-testid="turn-attachments" aria-label="Attachments">
    <li v-for="(a, i) in items" :key="a.id || i" class="pf-att-chip" :class="{ 'pf-att-bad': !!a.error }" data-testid="turn-attachment" :data-state="state(a)">
      <img v-if="thumb(a)" class="pf-att-img" :src="a.preview" alt="" data-testid="turn-attachment-thumb" />
      <span v-else class="pf-att-ico" aria-hidden="true">{{ icon(a) }}</span>
      <span class="pf-att-main">
        <span class="pf-att-name" :title="a.name">{{ a.name }}</span>
        <span v-if="a.error" class="pf-att-err" data-testid="turn-attachment-error">{{ a.error }}</span>
        <span v-else-if="a.uploading" class="pf-att-meta">Uploading…</span>
        <span v-else class="pf-att-meta">{{ size(a.size) }}</span>
      </span>
      <button type="button" class="pf-att-x" :disabled="busy" :aria-label="`Remove attachment: ${a.name}`" :title="`Remove ${a.name}`" data-testid="turn-attachment-remove" @click="$emit('remove', i)">×</button>
    </li>
  </ul>
</template>

<script setup>
import { isImageFile, getFileIcon, formatFileSize } from '@/utils/fileTypes'

// Issue #2532: compact chips for the reply bar's attachments (the list is the session's shared attachment slot, so the session
// message box shows the same files). Pure view: names are rendered as text, never as markup.
defineProps({ items: { type: Array, required: true }, busy: { type: Boolean, default: false } })
defineEmits(['remove'])

const thumb = (a) => !!a.preview && !a.error && isImageFile(a.name)
const icon = (a) => getFileIcon(a.name)
const state = (a) => (a.error ? 'error' : a.uploading ? 'uploading' : a.uploaded ? 'uploaded' : 'ready')
const size = (bytes) => formatFileSize(bytes || 0)
</script>

<style scoped>
.pf-att { flex: 1 1 100%; min-width: 0; margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 6px; max-height: 112px; overflow: auto; }
.pf-att-chip { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; flex: 0 1 220px; padding: 3px 4px 3px 6px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); color: var(--pf-text); font-size: 12.5px; }
.pf-att-bad { border-color: var(--pf-st-error); background: color-mix(in srgb, var(--pf-st-error) 10%, var(--pf-card)); }
.pf-att-img { flex: none; width: 32px; height: 32px; object-fit: cover; border-radius: 4px; }
.pf-att-ico { flex: none; width: 24px; text-align: center; }
.pf-att-main { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
.pf-att-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-att-meta { color: var(--pf-muted); font-size: 11.5px; }
.pf-att-err { color: var(--pf-text); font-size: 11.5px; overflow-wrap: anywhere; }
.pf-att-err::before { content: '! '; font-weight: 700; color: var(--pf-st-error); }
.pf-att-x { flex: none; width: 32px; min-height: 32px; border: 0; border-radius: 6px; background: transparent; color: var(--pf-text); font-size: 18px; line-height: 1; cursor: pointer; }
.pf-att-x:hover:not(:disabled) { background: var(--pf-accent-soft); }
.pf-att-x:disabled { opacity: 0.5; cursor: default; }
@media (max-width: 599.98px) { .pf-att-chip { flex: 1 1 calc(50% - 6px); min-width: 140px; } .pf-att { max-height: 96px; } }
@media (pointer: coarse) { .pf-att-x { width: 44px; min-height: 44px; } }
</style>
