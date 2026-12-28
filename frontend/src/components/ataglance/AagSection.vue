<template>
  <section class="aag-section" :aria-labelledby="headingId" :data-testid="`aag-section-${kind}`">
    <div class="aag-section-head">
      <h2 :id="headingId" class="aag-section-title" tabindex="-1" :data-aag-heading="kind">
        {{ title }} <span class="aag-count" data-testid="aag-count">{{ count }}</span>
      </h2>
      <slot name="actions" />
    </div>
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
  </section>
</template>

<script setup>
// Issue #2632: the frame of every At a Glance section (title, count, one-line description, empty / loading / failed states).
// A failed or loading app load is never shown as "nothing needs you". The count is inside the heading, so it is announced with it.
defineProps({
  kind: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, required: true },
  emptyText: { type: String, required: true },
  count: { type: Number, required: true },
  status: { type: String, default: 'loaded' }, // 'loading' | 'loaded' | 'failed'
  loadingText: { type: String, default: 'Loading sessions…' },
  failedText: { type: String, default: 'Sessions could not be loaded, so this list may be incomplete.' },
})
defineEmits(['retry'])
const headingId = `aag-h-${Math.random().toString(36).slice(2, 8)}`
</script>
