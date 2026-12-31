<template>
  <section v-if="actions.enabled" class="pf-opt-section" aria-labelledby="pf-opt-actions-h" data-testid="portfolio-options-actions">
    <h3 id="pf-opt-actions-h" class="pf-opt-h pf-opt-h-sr">Actions</h3>
    <div class="pf-opt-actions">
      <template v-if="single">
        <button type="button" class="pf-opt-btn" data-testid="portfolio-action-new-session" @click="run('new-session')">+ New session</button>
        <button type="button" class="pf-opt-btn" data-testid="portfolio-action-edit-project" @click="run('edit-project')">Edit project</button>
        <button type="button" class="pf-opt-btn" data-testid="portfolio-action-browse-deleted" @click="run('browse-deleted')">Browse deleted sessions…</button>
      </template>
      <button type="button" class="pf-opt-btn" data-testid="portfolio-action-new-project" @click="newProject">+ New project</button>
      <button
        type="button"
        class="pf-opt-btn"
        :disabled="resumeDisabled"
        :title="resumeTitle"
        data-testid="portfolio-action-resume"
        @click="resume"
      >Resume ({{ resumeLabel }})</button>
      <button
        v-if="actions.selection"
        type="button"
        class="pf-opt-btn"
        data-testid="portfolio-action-select"
        @click="select"
      >Select sessions…</button>
      <button
        type="button"
        class="pf-opt-btn pf-opt-danger"
        :disabled="stopCount === 0 || anyBusy"
        :title="stopCount === 0 ? 'Nothing to stop' : (anyBusy ? 'In progress' : undefined)"
        data-testid="portfolio-action-stop-all"
        @click="stop"
      >Stop all ({{ stopCount }})</button>
    </div>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { usePortfolioPanelInject } from '@/composables/usePortfolioPanel'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'

// Issue #2441 (P8): Actions for the current scope: project scope = that project, All = every project in
// scope. Counts are live (stop: the sessions' states; resume: the persisted snapshot, "?" when unknown).
// Clicking closes the panel first, then the confirmation bar opens.
const actions = usePortfolioActionsInject()
const panel = usePortfolioPanelInject()
const projectStore = useProjectStore()
const uiStore = useUIStore()

const fleet = computed(() => actions.fleet)
const scopeInfo = computed(() => actions.scopeInfo())
const scope = computed(() => scopeInfo.value.scope)
const single = computed(() => scope.value !== 'all' && !!projectStore.getProject(scope.value))
const ids = computed(() => (scope.value === 'all' ? scopeInfo.value.projectIds : [scope.value]))
const stopCount = computed(() => ids.value.reduce((n, id) => n + fleet.value.stopCount(id), 0))
const counts = computed(() => ids.value.map((id) => fleet.value.resumeCount(id)))
const unknown = computed(() => counts.value.some((c) => c === null))
const resumeTotal = computed(() => counts.value.reduce((n, c) => n + (c || 0), 0))
const resumeLabel = computed(() => (unknown.value ? '?' : String(resumeTotal.value)))
const anyBusy = computed(() => ids.value.some((id) => fleet.value.isBusy(id)))
const resumeDisabled = computed(() => unknown.value || resumeTotal.value === 0 || anyBusy.value)
const resumeTitle = computed(() => {
  if (unknown.value) return 'Snapshot unavailable'
  if (resumeTotal.value === 0) return 'Nothing to resume'
  return anyBusy.value ? 'In progress' : undefined
})

// focus returns to the ☰ button when the confirmation closes
const opener = () => document.querySelector('[data-testid="portfolio-options-button"]')
function newProject() { panel.close(); uiStore.showModal('create-project') }
function run(key) { panel.close(); actions.runProject(key, scope.value, { returnFocus: opener() }) }
// Select mode: close the panel first, then the selection bar appears (focus goes to the ☰ button, as for the confirmations)
function select() { panel.close(); actions.selection.enter() }
function stop() { panel.close(); fleet.value.askStop(ids.value, { returnFocus: opener() }) }
function resume() { panel.close(); fleet.value.askResume(ids.value, { returnFocus: opener() }) }
</script>

<style>
.pf-options-panel .pf-opt-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.pf-options-panel .pf-opt-danger:not(:disabled) { border-color: var(--pf-st-error); }
</style>
