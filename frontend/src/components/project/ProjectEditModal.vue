<template>
  <div
    class="modal fade"
    id="editProjectModal"
    tabindex="-1"
    aria-labelledby="editProjectModalLabel"
    aria-hidden="true"
    ref="modalElement"
  >
    <div class="modal-dialog">
      <div class="modal-content">
        <div class="modal-header">
          <h5 class="modal-title" id="editProjectModalLabel">Edit Project</h5>
          <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
        </div>
        <div class="modal-body">
          <form @submit.prevent="handleSubmit">
            <div class="mb-3">
              <label for="editProjectName" class="form-label">Project Name</label>
              <input
                type="text"
                class="form-control"
                id="editProjectName"
                v-model="formData.name"
                :class="{ 'is-invalid': errors.name }"
                placeholder="My Project"
                required
              />
              <div class="invalid-feedback" v-if="errors.name">{{ errors.name }}</div>
            </div>

            <div class="mb-3">
              <label class="form-label">Working Directory</label>
              <input
                type="text"
                class="form-control"
                :value="project?.working_directory"
                disabled
                readonly
              />
              <div class="form-text text-muted">
                Working directory cannot be changed after creation
              </div>
            </div>

            <div class="mb-3">
              <label for="editMaxConcurrentMinions" class="form-label">Max Concurrent Minions</label>
              <input
                type="number"
                class="form-control"
                id="editMaxConcurrentMinions"
                v-model.number="formData.maxConcurrentMinions"
                :class="{ 'is-invalid': errors.maxConcurrentMinions }"
                min="1"
              />
              <div class="invalid-feedback" v-if="errors.maxConcurrentMinions">{{ errors.maxConcurrentMinions }}</div>
              <div class="form-text">Maximum minions that can run simultaneously in this project.</div>
            </div>

            <div class="mb-3 form-check form-switch">
              <input
                type="checkbox"
                role="switch"
                class="form-check-input"
                id="editSummarizerOptOut"
                data-testid="project-summarizer-opt-out"
                v-model="formData.summarizerOptOut"
              />
              <label class="form-check-label" for="editSummarizerOptOut">Keep out of the summarizer</label>
              <div class="form-text">
                When the summarizer is on, one summarizer sees the text of finished turns from every project that has not opted out. Turn this on to
                keep this project's sessions out of it. Applies to the next finished turn; stored summaries stay until the retention period removes them.
              </div>
            </div>

            <div class="mb-3" data-testid="project-reachable-by">
              <label class="form-label">Reachable by</label>
              <OptionListWidget
                :value="formData.reachableBy"
                :options="REACHABLE_BY_OPTIONS"
                default-value="anyone"
                label="Reachable by"
                @update:value="formData.reachableBy = $event"
              />
              <div v-if="formData.reachableBy === 'own_tree' || formData.reachableBy === 'own_project_tree'" class="form-check form-switch mt-2">
                <input
                  type="checkbox"
                  role="switch"
                  class="form-check-input"
                  id="editReachableBySiblings"
                  data-testid="project-reachable-by-siblings"
                  v-model="formData.reachableBySiblings"
                />
                <label class="form-check-label" for="editReachableBySiblings">Include siblings</label>
              </div>
              <div class="form-text">
                Who can message the agents of this project. Applies to all its sessions; the stricter of this and a session's own setting wins.
                Whoever writes to an agent may always be answered.
              </div>
            </div>

            <div v-if="errorMessage" class="alert alert-danger" role="alert">
              {{ errorMessage }}
            </div>
          </form>

          <!-- Delete section -->
          <hr />
          <div class="danger-zone">
            <h6 class="text-danger">Danger Zone</h6>
            <p class="text-muted small">
              Deleting this project will also delete all {{ sessionCount }} session(s) and their data.
              This action cannot be undone.
            </p>
            <button
              type="button"
              class="btn btn-outline-danger"
              @click="showDeleteConfirmation = true"
              :disabled="isDeleting"
              aria-label="Delete project"
            >
              🗑️ Delete Project
            </button>
          </div>

          <!-- Delete confirmation -->
          <div v-if="showDeleteConfirmation" class="alert alert-warning mt-3" role="alert">
            <strong>Are you sure?</strong>
            <p class="mb-2">
              This will permanently delete the project "{{ project?.name }}" and all
              {{ sessionCount }} session(s).
            </p>
            <div class="d-flex gap-2">
              <button
                type="button"
                class="btn btn-danger btn-sm"
                @click="handleDelete"
                :disabled="isDeleting"
              >
                <span v-if="isDeleting" class="spinner-border spinner-border-sm me-2"></span>
                {{ isDeleting ? 'Deleting...' : 'Yes, Delete Permanently' }}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                @click="showDeleteConfirmation = false"
                :disabled="isDeleting"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
          <button
            type="button"
            class="btn btn-primary"
            @click="handleSubmit"
            :disabled="isSubmitting"
          >
            <span v-if="isSubmitting" class="spinner-border spinner-border-sm me-2"></span>
            {{ isSubmitting ? 'Saving...' : 'Save Changes' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import OptionListWidget from '@/components/configuration/fields/OptionListWidget.vue'
import { FIELD_SCHEMAS } from '@/components/configuration/fields/fieldSchemas.js'

const REACHABLE_BY_OPTIONS = FIELD_SCHEMAS.reach.find((f) => f.key === 'reachable_by').options

const projectStore = useProjectStore()
const uiStore = useUIStore()

// State
const project = ref(null)
const formData = ref({
  name: '',
  maxConcurrentMinions: 20,
  summarizerOptOut: false,
  reachableBy: 'anyone',
  reachableBySiblings: true
})
const errors = ref({
  name: '',
  maxConcurrentMinions: ''
})
const isSubmitting = ref(false)
const isDeleting = ref(false)
const errorMessage = ref('')
const showDeleteConfirmation = ref(false)
const modalElement = ref(null)
let modalInstance = null

// Computed
const sessionCount = computed(() => {
  return project.value?.session_ids?.length || 0
})

// Validate form
function validate() {
  errors.value = {}
  let isValid = true

  if (!formData.value.name.trim()) {
    errors.value.name = 'Project name is required'
    isValid = false
  }

  if (!formData.value.maxConcurrentMinions || formData.value.maxConcurrentMinions < 1) {
    errors.value.maxConcurrentMinions = 'Max concurrent minions must be at least 1'
    isValid = false
  }

  return isValid
}

// Handle form submission
async function handleSubmit() {
  if (!validate() || !project.value) {
    return
  }

  isSubmitting.value = true
  errorMessage.value = ''

  try {
    await projectStore.updateProject(project.value.project_id, {
      name: formData.value.name,
      max_concurrent_minions: formData.value.maxConcurrentMinions,
      summarizer_opt_out: formData.value.summarizerOptOut,
      // "" clears the setting back to Anyone allowed
      reachable_by: formData.value.reachableBy === 'anyone' ? '' : formData.value.reachableBy,
      reachable_by_include_siblings: formData.value.reachableBySiblings
    })

    // Close modal
    if (modalInstance) {
      modalInstance.hide()
    }
  } catch (error) {
    console.error('Failed to update project:', error)
    errorMessage.value = error.message || 'Failed to update project. Please try again.'
  } finally {
    isSubmitting.value = false
  }
}

// Handle delete
async function handleDelete() {
  if (!project.value) return

  isDeleting.value = true
  errorMessage.value = ''

  try {
    await projectStore.deleteProject(project.value.project_id)

    // Close modal
    if (modalInstance) {
      modalInstance.hide()
    }
  } catch (error) {
    console.error('Failed to delete project:', error)
    errorMessage.value = error.message || 'Failed to delete project. Please try again.'
  } finally {
    isDeleting.value = false
  }
}

// Reset form
function resetForm() {
  formData.value = {
    name: '',
    maxConcurrentMinions: 20,
    summarizerOptOut: false,
    reachableBy: 'anyone',
    reachableBySiblings: true
  }
  errors.value = {}
  errorMessage.value = ''
  showDeleteConfirmation.value = false
}

// Handle modal shown event
function onModalShown() {
  // Focus name input
  const nameInput = document.getElementById('editProjectName')
  if (nameInput) {
    nameInput.focus()
    nameInput.select()
  }
}

// Handle modal hidden event
function onModalHidden() {
  resetForm()
  project.value = null
  uiStore.hideModal()
}

// Watch for modal show requests from UI store
watch(
  () => uiStore.currentModal,
  (modal) => {
    if (modal?.name === 'edit-project' && modalInstance) {
      const data = modal.data || {}
      project.value = data.project
      if (project.value) {
        formData.value.name = project.value.name
        formData.value.maxConcurrentMinions = project.value.max_concurrent_minions ?? 20
        formData.value.summarizerOptOut = project.value.summarizer_opt_out === true
        formData.value.reachableBy = project.value.reachable_by || 'anyone'
        formData.value.reachableBySiblings = project.value.reachable_by_include_siblings !== false
      }
      modalInstance.show()
    }
  }
)

// Initialize Bootstrap modal
onMounted(() => {
  if (modalElement.value) {
    import('bootstrap/js/dist/modal').then(({ default: Modal }) => {
      modalInstance = new Modal(modalElement.value)

      modalElement.value.addEventListener('shown.bs.modal', onModalShown)
      modalElement.value.addEventListener('hidden.bs.modal', onModalHidden)
    })
  }
})

// Cleanup
onUnmounted(() => {
  if (modalElement.value) {
    modalElement.value.removeEventListener('shown.bs.modal', onModalShown)
    modalElement.value.removeEventListener('hidden.bs.modal', onModalHidden)
  }
  if (modalInstance) {
    modalInstance.dispose()
  }
})
</script>

<style scoped>
.danger-zone {
  padding: 1rem;
  border: 1px solid #dc3545;
  border-radius: 0.25rem;
  background-color: #fff5f5;
}

.spinner-border-sm {
  width: 1rem;
  height: 1rem;
  border-width: 0.15em;
}
</style>
