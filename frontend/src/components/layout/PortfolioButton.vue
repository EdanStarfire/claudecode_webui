<template>
  <button
    type="button" class="pf-nav-btn" :class="{ 'pf-nav-active': active }" :aria-current="active ? 'page' : null"
    aria-label="Portfolio" title="Portfolio" data-testid="portfolio-button" @click="go"
  >
    <svg class="pf-nav-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.5 4h11"></path>
      <path d="M2.5 8h7"></path>
      <path d="M2.5 12h9"></path>
    </svg>
    <span class="pf-nav-label" aria-hidden="true">Portfolio</span>
  </button>
</template>

<script setup>
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'

// Header entry of the Portfolio, between At a Glance and Follow-ups. From any other page it opens the last used Portfolio scope
// (recorded by `router.afterEach`); a project that no longer exists falls back to All. On the Portfolio itself it does nothing.
const route = useRoute()
const router = useRouter()
const projectStore = useProjectStore()
const uiStore = useUIStore()
const active = computed(() => route.name === 'portfolio')

function target() {
  const resolved = router.resolve(uiStore.lastPortfolioRoute || '/portfolio')
  const raw = resolved.query.project
  const project = Array.isArray(raw) ? raw[0] : raw
  if (project && projectStore.projects.size && !projectStore.projects.has(project)) return '/portfolio'
  return resolved.fullPath
}

function go() {
  if (!active.value) router.push(target())
}
</script>

<style scoped>
.pf-nav-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  background: transparent;
  color: var(--pf-text);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.pf-nav-btn::before { content: ''; position: absolute; left: 0; right: 0; top: 50%; height: 32px; transform: translateY(-50%); }
.pf-nav-btn.pf-nav-active { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); }
.pf-nav-btn:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: 1px; }
.pf-nav-icon { flex: none; }
@media (max-width: 480px) {
  .pf-nav-label { display: none; }
  .pf-nav-btn { width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); padding: 0; justify-content: center; border-radius: var(--hdr-btn-radius, 6px); }
}
@media (pointer: coarse) {
  .pf-nav-btn::before { height: 44px; min-width: 44px; left: 50%; right: auto; width: max(100%, 44px); transform: translate(-50%, -50%); }
}
</style>
