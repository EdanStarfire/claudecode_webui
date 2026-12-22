<template>
  <span class="commit-markers">
    <span v-if="commit.is_current" class="badge text-bg-primary ms-1" data-testid="commit-current">current</span>
    <span v-if="commit.origin_status === 'new_on_origin'" class="badge text-bg-info ms-1" data-testid="commit-new">new on origin</span>
    <span v-else-if="commit.origin_status === 'local_only'" class="badge text-bg-secondary ms-1" data-testid="commit-local-only">local only</span>
  </span>
</template>

<script setup>
defineProps({
  commit: { type: Object, required: true }
})
</script>
