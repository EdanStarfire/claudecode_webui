<template>
  <div
    class="modal fade"
    id="moveSessionsModal"
    tabindex="-1"
    aria-labelledby="moveSessionsModalLabel"
    aria-hidden="true"
    ref="modalElement"
    data-testid="move-sessions-modal"
  >
    <div class="modal-dialog modal-dialog-scrollable move-dialog">
      <div class="modal-content">
        <form @submit.prevent="submit">
          <div class="modal-header">
            <h5 id="moveSessionsModalLabel" class="modal-title">{{ title }}</h5>
            <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
          </div>
          <div class="modal-body move-body">
            <template v-if="phase !== 'report'">
              <div class="mb-3">
                <label for="moveTargetProject" class="form-label">Target project</label>
                <select
                  id="moveTargetProject"
                  ref="targetSelect"
                  v-model="targetId"
                  class="form-select"
                  data-testid="move-target"
                  :disabled="phase === 'moving'"
                >
                  <option value="" disabled>Choose a project…</option>
                  <option v-for="p in targets" :key="p.project_id" :value="p.project_id">{{ p.name }}</option>
                </select>
              </div>

              <div v-if="hasChildren" class="form-check mb-3">
                <input
                  id="moveIncludeChildren"
                  v-model="includeChildren"
                  type="checkbox"
                  class="form-check-input"
                  data-testid="move-include-children"
                  :disabled="phase === 'moving'"
                />
                <label class="form-check-label" for="moveIncludeChildren">{{ sessionIds.length === 1 ? 'Move the sessions below it too' : 'Move the sessions below them too' }}</label>
                <div class="form-text">
                  {{ includeChildren ? 'A session moves together with everything below it.' : 'Only the selected sessions move; their children stay where they are and remain their children, across the project edge.' }}
                </div>
              </div>

              <p v-if="!targetId" class="text-body-secondary mb-0" data-testid="move-pick-target">
                Choose the project to see what moves and what cannot.
              </p>
              <p v-else-if="checking && !check" class="text-body-secondary mb-0" role="status">Checking…</p>
              <p v-if="errorText" class="alert alert-danger" role="alert" data-testid="move-error">{{ errorText }}</p>

              <template v-if="check">
                <section v-if="okEntries.length" class="mb-3" aria-label="What moves" data-testid="move-will-move">
                  <h6 class="move-heading">What moves</h6>
                  <ul class="move-list">
                    <li v-for="r in okEntries" :key="r.session_id" class="move-item">
                      <span class="move-name">{{ r.name }}</span>
                      <span v-if="r.moves.length > 1" class="move-sub">with {{ nameList(r.moves.filter((m) => m.session_id !== r.session_id)) }} ({{ r.moves.length }} sessions)</span>
                      <span v-if="r.schedule_count" class="move-sub">{{ r.schedule_count === 1 ? '1 schedule moves' : `${r.schedule_count} schedules move` }} with it, with state, next run and history</span>
                      <span v-if="r.parent_kept" class="move-sub move-note" data-testid="move-parent-kept">
                        Keeps its parent {{ r.parent_kept.name || 'session' }}<template v-if="r.parent_kept.project_name"> in {{ r.parent_kept.project_name }}</template>.
                      </span>
                      <span v-if="r.children_kept.length" class="move-sub move-note" data-testid="move-children-kept">
                        {{ nameList(r.children_kept) }} stay{{ r.children_kept.length === 1 ? 's' : '' }} behind and remain{{ r.children_kept.length === 1 ? 's' : '' }} its child{{ r.children_kept.length === 1 ? '' : 'ren' }}.
                      </span>
                    </li>
                  </ul>
                </section>

                <section v-if="problems.length" class="mb-3" aria-label="Problems" data-testid="move-problems">
                  <h6 class="move-heading">Cannot move</h6>
                  <ul class="move-list">
                    <li v-for="r in problems" :key="r.session_id" class="move-item move-refused">
                      <span class="move-name">{{ r.name }}</span>
                      <span v-for="(reason, i) in r.reasons" :key="i" class="move-sub" :data-code="reason.code">{{ reasonText(reason) }}</span>
                    </li>
                  </ul>
                </section>

                <section v-if="renameRows.length" class="mb-3" aria-label="Rename" data-testid="move-renames">
                  <h6 class="move-heading">Rename to move</h6>
                  <div v-for="c in renameRows" :key="c.session_id" class="move-rename">
                    <label :for="`move-rename-${c.session_id}`" class="form-label">{{ c.name }}</label>
                    <div class="input-group">
                      <input
                        :id="`move-rename-${c.session_id}`"
                        v-model="edits[c.session_id]"
                        type="text"
                        class="form-control"
                        maxlength="200"
                        :placeholder="c.suggestion"
                        :data-testid="`move-rename-${c.session_id}`"
                        @input="recheckSoon"
                      />
                      <button v-if="c.suggestion" type="button" class="btn btn-outline-secondary" @click="useSuggestion(c)">Use “{{ c.suggestion }}”</button>
                    </div>
                  </div>
                </section>

                <p v-if="warnings.length" class="alert alert-warning" role="note" data-testid="move-summary-warning">
                  {{ targetName }} is not kept out of the summarizer but the old project is: the turns of {{ nameList(warnings.map((n) => ({ name: n }))) }} will be summarized from now on.
                </p>
                <p class="form-text mb-0" data-testid="move-records-note">
                  Records from before the move (analytics, summaries, audit log) keep the old project; new ones use the new project.
                </p>
              </template>
            </template>

            <section v-else aria-label="Result" data-testid="move-report">
              <ul class="move-list">
                <li v-for="r in reportEntries" :key="r.session_id" class="move-item" :class="{ 'move-refused': r.status !== 'moved' }" :data-status="r.status">
                  <span class="move-name">{{ r.name }}</span>
                  <span class="move-sub">
                    <strong>{{ r.status === 'moved' ? 'Moved' : r.status === 'failed' ? 'Failed' : 'Not moved' }}</strong>
                    <template v-if="r.status === 'moved'"> to {{ targetName }}<template v-if="r.moves.length > 1"> with {{ r.moves.length - 1 }} more</template></template>
                  </span>
                  <span v-for="(reason, i) in r.reasons" :key="i" class="move-sub">{{ reasonText(reason) }}</span>
                  <span v-if="r.moves_with" class="move-sub">Moved with its parent.</span>
                </li>
              </ul>
            </section>
          </div>
          <div class="modal-footer">
            <button v-if="phase !== 'report'" type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
            <button v-if="phase !== 'report'" type="submit" class="btn btn-primary" data-testid="move-confirm" :disabled="!canConfirm">
              <span v-if="phase === 'moving'" class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>
              {{ confirmLabel }}
            </button>
            <button v-else ref="closeButton" type="button" class="btn btn-primary" data-bs-dismiss="modal" data-testid="move-close">Close</button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { api } from '@/utils/api'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { clashes, effectiveRenames, moveErrorText, movingCount, nameList, reasonText, refusedEntries, summaryWarnings } from '@/utils/sessionMove'

// Issue #2744: "Move to project…" (session menu, Portfolio selection bar). Opened with
// uiStore.showModal('move-sessions', { sessionIds, onDone }). It asks the backend for a dry run whenever the target, the
// children option or a new name changes, shows what moves and what cannot, and reports every session as moved or refused.
const projectStore = useProjectStore()
const sessionStore = useSessionStore()
const uiStore = useUIStore()

const modalElement = ref(null)
const targetSelect = ref(null)
const closeButton = ref(null)
let modalInstance = null
let onDone = null

const sessionIds = ref([])
const targetId = ref('')
const includeChildren = ref(true)
const edits = reactive({})
const check = ref(null)
const report = ref(null)
const checking = ref(false)
const errorText = ref('')
const phase = ref('form') // form | moving | report
let token = 0
let timer = null

const nameOf = (id) => sessionStore.getSession(id)?.name || ''
const hasChildren = computed(() => sessionIds.value.some((id) => (sessionStore.getSession(id)?.child_minion_ids || []).length > 0))
const title = computed(() => (phase.value === 'report' ? 'Move result' : sessionIds.value.length === 1 ? `Move ${nameOf(sessionIds.value[0]) || 'session'} to another project` : `Move ${sessionIds.value.length} sessions to another project`))
// A project is offered unless every selected session is already in it; the summarizer project never is.
const targets = computed(() => projectStore.orderedProjects.filter((p) => !sessionIds.value.every((id) => sessionStore.getSession(id)?.project_id === p.project_id)))
const targetName = computed(() => projectStore.getProject(targetId.value)?.name || 'the new project')

const entries = computed(() => check.value?.results || [])
const okEntries = computed(() => entries.value.filter((r) => r.status === 'ok' && !r.moves_with))
const problems = computed(() => refusedEntries(entries.value))
const warnings = computed(() => summaryWarnings(entries.value))
const seenClashes = reactive(new Map())
const renameRows = computed(() => [...seenClashes.values()])
const reportEntries = computed(() => report.value?.results || [])
const willMove = computed(() => movingCount(entries.value, 'ok'))
const canConfirm = computed(() => phase.value === 'form' && !!targetId.value && !checking.value && willMove.value > 0)
const confirmLabel = computed(() => {
  if (phase.value === 'moving') return 'Moving…'
  const n = willMove.value
  const total = sessionIds.value.length
  return n === 0 ? 'Move' : problems.value.length ? `Move ${n} (${problems.value.length} of ${total} refused)` : `Move ${n === 1 ? '1 session' : `${n} sessions`}`
})

const body = (dry) => ({
  session_ids: sessionIds.value,
  target_project_id: targetId.value,
  include_children: includeChildren.value,
  renames: effectiveRenames(edits, nameOf),
  dry_run: dry,
})

async function runCheck() {
  if (!targetId.value || !sessionIds.value.length) { check.value = null; return }
  const mine = ++token
  checking.value = true
  errorText.value = ''
  try {
    const result = await api.post('/api/sessions/move', body(true))
    if (mine !== token) return
    check.value = result
    for (const c of clashes(result.results)) if (!seenClashes.has(c.session_id)) {
      seenClashes.set(c.session_id, c)
      edits[c.session_id] = c.name
    }
  } catch (e) {
    if (mine !== token) return
    check.value = null
    errorText.value = moveErrorText(e)
  } finally {
    if (mine === token) checking.value = false
  }
}
const recheckSoon = () => { clearTimeout(timer); timer = setTimeout(runCheck, 300) }
const useSuggestion = (c) => { edits[c.session_id] = c.suggestion; runCheck() }
watch([targetId, includeChildren], () => { clearTimeout(timer); runCheck() })

async function submit() {
  if (!canConfirm.value) return
  phase.value = 'moving'
  errorText.value = ''
  try {
    report.value = await api.post('/api/sessions/move', body(false))
    phase.value = 'report'
    nextTick(() => closeButton.value?.focus()) // the submit button is gone: keep the keyboard inside the dialog
    if (onDone) onDone(report.value)
  } catch (e) {
    phase.value = 'form'
    errorText.value = moveErrorText(e)
  }
}

function reset() {
  clearTimeout(timer)
  token++
  sessionIds.value = []
  targetId.value = ''
  includeChildren.value = true
  for (const k of Object.keys(edits)) delete edits[k]
  seenClashes.clear()
  check.value = null
  report.value = null
  checking.value = false
  errorText.value = ''
  phase.value = 'form'
  onDone = null
}

watch(() => uiStore.currentModal, (modal) => {
  if (modal?.name === 'move-sessions' && modalInstance) {
    reset()
    const data = modal.data || {}
    sessionIds.value = [...(data.sessionIds || [])]
    onDone = data.onDone || null
    if (targets.value.length === 1) targetId.value = targets.value[0].project_id
    modalInstance.show()
  }
})

const onShown = () => targetSelect.value?.focus()
const onHidden = () => { reset(); uiStore.hideModal() }

onMounted(() => {
  if (modalElement.value) {
    import('bootstrap/js/dist/modal').then(({ default: Modal }) => {
      modalInstance = new Modal(modalElement.value)
      modalElement.value.addEventListener('shown.bs.modal', onShown)
      modalElement.value.addEventListener('hidden.bs.modal', onHidden)
    })
  }
})
onUnmounted(() => {
  clearTimeout(timer)
  if (modalElement.value) {
    modalElement.value.removeEventListener('shown.bs.modal', onShown)
    modalElement.value.removeEventListener('hidden.bs.modal', onHidden)
  }
  if (modalInstance) modalInstance.dispose()
})
</script>

<style scoped>
.move-body { overflow-wrap: anywhere; }
.move-heading { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.03em; color: var(--bs-secondary-color); margin-bottom: 0.4rem; }
.move-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.5rem; }
.move-item { display: flex; flex-direction: column; gap: 0.15rem; padding: 0.5rem 0.75rem; border: 1px solid var(--bs-border-color); border-left-width: 4px; border-left-color: var(--bs-success); border-radius: 0.375rem; background: var(--bs-body-bg); }
.move-refused { border-left-color: var(--bs-danger); }
.move-name { font-weight: 600; }
.move-sub { font-size: 0.875rem; color: var(--bs-secondary-color); }
.move-note { color: var(--bs-body-color); }
.move-rename + .move-rename { margin-top: 0.5rem; }
@media (pointer: coarse) {
  .move-dialog .btn, .move-dialog .form-select, .move-dialog .form-control, .move-dialog .btn-close { min-height: 44px; }
  .move-dialog .btn-close { min-width: 44px; }
  .move-dialog .form-check-input { width: 1.5rem; height: 1.5rem; }
}
@media (max-width: 575.98px) {
  .move-dialog .input-group { flex-wrap: wrap; }
  .move-dialog .input-group > .btn { flex: 1 1 100%; margin-left: 0; border-radius: 0.375rem; margin-top: 0.25rem; }
  .move-dialog .modal-footer { flex-wrap: wrap; }
  .move-dialog .modal-footer .btn { flex: 1 1 auto; }
}
</style>
