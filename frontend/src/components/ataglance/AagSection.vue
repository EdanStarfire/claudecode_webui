<template>
  <section class="aag-section" :aria-labelledby="headingId" :data-testid="`aag-section-${kind}`">
    <div class="aag-section-head">
      <h2 :id="headingId" class="aag-section-title" :class="{ 'aag-section-title-fold': collapsible }" tabindex="-1" :data-aag-heading="kind">
        <button v-if="collapsible" type="button" class="aag-fold-btn" :aria-expanded="open" :aria-controls="bodyId" data-testid="aag-fold" @click="open = !open">
          <span>{{ title }}</span>
          <span v-if="foldNote" class="aag-fold-note" data-testid="aag-fold-note">{{ foldNote }}</span>
          <span v-else class="aag-count" data-testid="aag-count">{{ count }}</span>
          <span class="aag-fold-chevron" :class="{ 'aag-fold-open': open }" aria-hidden="true" />
        </button>
        <template v-else>{{ title }} <span class="aag-count" data-testid="aag-count">{{ count }}</span></template>
      </h2>
      <div v-show="shown" class="aag-section-actions"><slot name="actions" /></div>
    </div>
    <div v-show="shown" :id="bodyId" class="aag-section-body">
      <p class="aag-section-desc">{{ description }}</p>
      <ul v-if="count > 0" class="aag-list">
        <slot />
      </ul>
      <p v-else-if="status === 'loading'" class="aag-empty" data-testid="aag-loading" role="status">{{ loadingText }}</p>
      <div v-else-if="status === 'failed'" class="aag-empty aag-failed" data-testid="aag-failed" role="status">
        <span>{{ failedText }}</span>
        <button type="button" class="aag-btn" @click="$emit('retry')">Retry</button>
      </div>
      <p v-else class="aag-empty" data-testid="aag-empty">{{ emptyText }}</p>
      <slot name="after" />
    </div>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'

// Issue #2632: the frame of every At a Glance section (title, count, one-line description, empty / loading / failed states).
// A failed or loading app load is never shown as "nothing needs you". The count is inside the heading, so it is announced with it.
const props = defineProps({
  kind: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, required: true },
  emptyText: { type: String, required: true },
  count: { type: Number, required: true },
  status: { type: String, default: 'loaded' }, // 'loading' | 'loaded' | 'failed'
  loadingText: { type: String, default: 'Loading sessions…' },
  // Issue #2698: a collapsible section starts closed on every mount; closed it shows only title + count (or why there is no count).
  collapsible: { type: Boolean, default: false },
  failedText: { type: String, default: 'Sessions could not be loaded, so this list may be incomplete.' },
})
defineEmits(['retry'])
const open = ref(false)
const shown = computed(() => !props.collapsible || open.value)
const foldNote = computed(() => {
  if (!props.collapsible || open.value) return ''
  return props.status === 'failed' ? 'Could not be loaded' : props.status === 'loading' ? 'Loading…' : ''
})
const bodyId = `aag-b-${Math.random().toString(36).slice(2, 8)}`
const headingId = `aag-h-${Math.random().toString(36).slice(2, 8)}`
</script>
