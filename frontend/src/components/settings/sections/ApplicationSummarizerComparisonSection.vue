<template>
  <div class="app-section" data-testid="summarizer-comparison-section">
    <SettingsToolbar title="Summary comparison" :show-save-cancel="false" />
    <div class="section-body">
      <SummarizerComparison />
    </div>
  </div>
</template>

<script setup>
import SettingsToolbar from '../SettingsToolbar.vue'
import SummarizerComparison from '@/components/summarizer/SummarizerComparison.vue'
</script>

<style scoped>
.app-section { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
.section-body { flex: 1; padding: 20px; overflow-y: auto; }
@media (max-width: 575.98px) { .section-body { padding: 12px; } }
</style>
