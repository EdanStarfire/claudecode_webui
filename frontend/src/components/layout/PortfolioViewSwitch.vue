<template>
  <div
    class="pf-view-switch"
    role="radiogroup"
    aria-label="View"
    data-testid="portfolio-view-switch"
  >
    <button
      v-for="(opt, i) in OPTIONS"
      :key="opt.value"
      :ref="el => { buttons[i] = el }"
      type="button"
      role="radio"
      class="pf-view-switch-seg"
      :class="{ active: !onAtAGlance && uiStore.viewMode === opt.value, stored: onAtAGlance && uiStore.viewMode === opt.value }"
      :aria-checked="uiStore.viewMode === opt.value ? 'true' : 'false'"
      :tabindex="uiStore.viewMode === opt.value ? 0 : -1"
      :data-testid="`view-switch-${opt.value}`"
      @click="choose(opt.value)"
      @keydown="onKeydown($event, i)"
    >{{ opt.label }}</button>
  </div>
</template>

<script setup>
import { computed, nextTick } from 'vue'
import { isNavigationFailure, NavigationFailureType, useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'

// Issue #2428: Overview | Portfolio switch in the header brand block.
// Choosing a mode stores the preference first (so the router guard sees it), then navigates (D-B):
//   Portfolio: /project/X -> /portfolio?project=X; /overview -> /portfolio; any other route -> preference only.
//   Overview:  /portfolio?project=X -> /project/X; /portfolio (all or unknown scope) -> /overview;
//              any other route -> preference only.
// Issue #2632: from At a Glance (a section of its own) both sides ALWAYS navigate, back to the last scope of that view
// (a deleted project falls back to its start page); the stored choice is only highlighted as `stored`, not as the current page.
const OPTIONS = [
  { value: 'overview', label: 'Overview' },
  { value: 'portfolio', label: 'Portfolio' },
]

const uiStore = useUIStore()
const route = useRoute()
const router = useRouter()
const projectStore = useProjectStore()
const buttons = []

const onAtAGlance = computed(() => route.name === 'at-a-glance' || route.name === 'followups')

function targetFromAtAGlance(mode) {
  const resolved = router.resolve(uiStore.lastViewRoutes[mode] || (mode === 'portfolio' ? '/portfolio' : '/overview'))
  const raw = resolved.name === 'project' ? resolved.params.projectId : resolved.query.project
  const project = Array.isArray(raw) ? raw[0] : raw
  if (project && projectStore.projects.size && !projectStore.projects.has(project)) {
    return { path: mode === 'portfolio' ? '/portfolio' : '/overview' }
  }
  return resolved.fullPath
}

function targetFor(mode) {
  if (onAtAGlance.value) return targetFromAtAGlance(mode)
  if (mode === 'portfolio') {
    if (route.name === 'project') return { path: '/portfolio', query: { project: route.params.projectId } }
    if (route.name === 'home') return { path: '/portfolio' }
    return null
  }
  if (route.name === 'portfolio') {
    const project = Array.isArray(route.query.project) ? route.query.project[0] : route.query.project
    // An unknown (deleted / mistyped) scope falls back to All on the page, so Overview goes home too.
    const known = project && (!projectStore.projects.size || projectStore.projects.has(project))
    return known ? { path: `/project/${encodeURIComponent(project)}` } : { path: '/overview' }
  }
  return null
}

async function choose(mode) {
  if (mode === uiStore.viewMode && !onAtAGlance.value) return
  const previous = uiStore.viewMode
  const target = targetFor(mode)
  uiStore.setViewMode(mode)
  if (!target) return
  const failure = await router.push(target)
  // A navigation blocked by the settings dirty guard leaves the page unchanged: keep the switch
  // truthful. Duplicated or superseded navigations are not blocks and must not roll back.
  if (isNavigationFailure(failure, NavigationFailureType.aborted)) uiStore.setViewMode(previous)
}

function onKeydown(e, i) {
  let next = null
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % OPTIONS.length
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + OPTIONS.length) % OPTIONS.length
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = OPTIONS.length - 1
  else if (e.key === ' ' || e.key === 'Enter') {
    e.preventDefault()
    choose(OPTIONS[i].value)
    return
  }
  if (next === null) return
  e.preventDefault()
  choose(OPTIONS[next].value)
  nextTick(() => buttons[next]?.focus())
}
</script>

<style scoped>
/* Compact, quiet two-state switch (beta-style feature). The visual segment is 22px tall; the touch
   hit area is decoupled from it by a transparent 32px ::before, so layout and visuals do not grow. */
.pf-view-switch {
  display: inline-flex;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  background: transparent;
  flex-shrink: 0;
}

.pf-view-switch-seg {
  position: relative;
  height: 22px;
  padding: 0 7px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--pf-text); /* sits on the header surface: text/header is a gated pair */
  font-size: 11px;
  font-weight: 500;
  line-height: 22px;
  cursor: pointer;
  white-space: nowrap;
}

.pf-view-switch-seg::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  height: 32px;
  transform: translateY(-50%);
}

.pf-view-switch-seg.active {
  background: var(--pf-accent-btn);
  color: var(--pf-on-accent);
}

.pf-view-switch-seg.stored {
  box-shadow: inset 0 0 0 1px var(--pf-accent);
}

.pf-view-switch-seg:focus-visible {
  /* the global `button:focus { outline: none !important }` would hide the ring */
  outline: 2px solid var(--pf-accent) !important;
  outline-offset: 1px;
}

@media (max-width: 480px) {
  .pf-view-switch-seg { padding: 0 6px; }
}
</style>
