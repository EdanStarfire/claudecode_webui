<template>
  <div ref="root" class="pf-select">
    <button
      ref="trigger"
      type="button"
      class="pf-select-trigger"
      aria-haspopup="listbox"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="listId"
      :aria-label="`Project scope: ${current.label}`"
      data-testid="portfolio-project-select"
      @click="toggle"
      @keydown="onTriggerKeydown"
    >
      <span class="pf-select-label">{{ current.label }}</span>{{ ' ' }}<span class="pf-select-count">{{ current.count }}</span>
      <span class="pf-select-caret" aria-hidden="true">&#9662;</span>
    </button>
    <ul
      v-if="open"
      :id="listId"
      ref="list"
      class="pf-select-list"
      role="listbox"
      tabindex="-1"
      aria-label="Project scope"
      :aria-activedescendant="optionId(activeIndex)"
      data-testid="portfolio-project-list"
      @keydown="onListKeydown"
    >
      <li
        v-for="(opt, i) in options"
        :id="optionId(i)"
        :key="opt.id"
        role="option"
        class="pf-select-option"
        :class="{ active: i === activeIndex, selected: opt.id === scope }"
        :aria-selected="opt.id === scope ? 'true' : 'false'"
        :title="opt.label"
        @click="pick(opt)"
        @mousemove="activeIndex = i"
      >
        <span class="pf-select-label">{{ opt.label }}</span>{{ ' ' }}<span class="pf-select-count">{{ opt.count }}</span>
      </li>
    </ul>
  </div>
</template>

<script>
// Module scope: one counter shared by every instance (a counter inside <script setup> restarts per instance).
let uidCounter = 0
function nextUid() { return ++uidCounter }
</script>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { ALL_SCOPE, countSessions, projectCounts } from '@/utils/portfolioScope'
import { ESC_PRIORITY, usePortfolioEscLayer } from '@/composables/usePortfolioEsc'

// Issue #2428 (D-D): custom listbox so every option can carry its live session count.
const props = defineProps({
  scope: { type: String, default: ALL_SCOPE },
})

const router = useRouter()
const projectStore = useProjectStore()
const sessionStore = useSessionStore()

const listId = `pf-select-list-${nextUid()}`
const optionId = (i) => `${listId}-opt-${i}`

let typeBuffer = ''
let typeTimer = null

const root = ref(null)
const trigger = ref(null)
const list = ref(null)
const open = ref(false)
const activeIndex = ref(0)

const options = computed(() => {
  const counts = projectCounts(projectStore.projects, sessionStore.sessions)
  const all = countSessions(ALL_SCOPE, projectStore.projects, sessionStore.sessions).total
  return [
    { id: ALL_SCOPE, label: 'All projects', count: all },
    ...projectStore.orderedProjects.map((p) => ({
      id: p.project_id,
      label: p.name || p.project_id,
      count: counts.get(p.project_id) ?? 0,
    })),
  ]
})

const current = computed(() => options.value.find((o) => o.id === props.scope) || options.value[0])

function openList() {
  activeIndex.value = Math.max(0, options.value.findIndex((o) => o.id === props.scope))
  open.value = true
  nextTick(() => list.value?.focus())
}

function close(refocus = true) {
  open.value = false
  typeBuffer = ''
  if (refocus) nextTick(() => trigger.value?.focus())
}

usePortfolioEscLayer({ id: 'projectSelect', priority: ESC_PRIORITY.projectSelect, isOpen: () => open.value, close: () => close() })

function toggle() {
  if (open.value) close()
  else openList()
}

function pick(opt) {
  close()
  if (!opt) return
  if (opt.id === props.scope) return
  // Query-only change on /portfolio: the dirty guard is skipped and the redirect branch never matches.
  router.push({ path: '/portfolio', query: opt.id === ALL_SCOPE ? {} : { project: opt.id } })
}

function onTriggerKeydown(e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    if (!open.value) openList()
  }
}

function onListKeydown(e) {
  const last = options.value.length - 1
  if (e.key === 'ArrowDown') { e.preventDefault(); activeIndex.value = Math.min(last, activeIndex.value + 1) }
  else if (e.key === 'ArrowUp') { e.preventDefault(); activeIndex.value = Math.max(0, activeIndex.value - 1) }
  else if (e.key === 'Home') { e.preventDefault(); activeIndex.value = 0 }
  else if (e.key === 'End') { e.preventDefault(); activeIndex.value = last }
  else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(options.value[activeIndex.value]) }
  else if (e.key === 'Tab') { close(false) }
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    typeBuffer += e.key.toLowerCase()
    clearTimeout(typeTimer)
    typeTimer = setTimeout(() => { typeBuffer = '' }, 700)
    const hit = options.value.findIndex((o) => o.label.toLowerCase().startsWith(typeBuffer))
    if (hit >= 0) activeIndex.value = hit
  }
}

// Options can shrink while the list is open (a project is deleted elsewhere): keep the highlight valid.
watch(() => options.value.length, (n) => {
  if (activeIndex.value > n - 1) activeIndex.value = Math.max(0, n - 1)
})

watch(activeIndex, () => {
  if (!open.value) return
  nextTick(() => document.getElementById(optionId(activeIndex.value))?.scrollIntoView?.({ block: 'nearest' }))
})

function onDocPointer(e) {
  if (open.value && root.value && !root.value.contains(e.target)) close(false)
}
document.addEventListener('mousedown', onDocPointer)
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocPointer)
  clearTimeout(typeTimer)
})
</script>

<style scoped>
.pf-select {
  position: relative;
  min-width: 0;
  max-width: 100%;
}

.pf-select-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  max-width: 100%;
  padding: 0 10px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 13px;
  cursor: pointer;
}

.pf-select-trigger:focus-visible,
.pf-select-list:focus-visible {
  /* the global `button:focus { outline: none !important }` would hide the ring */
  outline: 2px solid var(--pf-accent) !important;
  outline-offset: 1px;
}

.pf-select-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.pf-select-count {
  color: var(--pf-muted);
  font-variant-numeric: tabular-nums;
}

.pf-select-caret { color: var(--pf-muted); font-size: 11px; }

.pf-select-list {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 200;
  min-width: 100%;
  width: max-content;
  max-width: min(360px, 90vw);
  max-height: 320px;
  overflow-y: auto;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--pf-card);
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  box-shadow: 0 6px 16px color-mix(in srgb, var(--pf-text) 25%, transparent);
}

.pf-select-option {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 32px;
  padding: 0 8px;
  border-radius: 4px;
  color: var(--pf-text);
  font-size: 13px;
  cursor: pointer;
}

.pf-select-option.active { background: var(--pf-accent-soft); }
.pf-select-option.selected .pf-select-label { font-weight: 600; }
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-select-trigger, .pf-select-option { min-height: 44px; }
}
</style>
