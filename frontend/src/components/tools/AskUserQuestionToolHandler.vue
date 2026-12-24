<template>
  <div class="ask-user-question-handler">
    <!-- Orphaned mode: session interrupted before user could answer -->
    <template v-if="isOrphaned">
      <div v-if="questions.length > 0" class="questions-container">
        <div v-for="(question, qIndex) in questions" :key="qIndex" class="question-block orphaned mb-3">
          <div class="question-header d-flex align-items-center gap-2 mb-2">
            <span v-if="question.header" class="badge bg-secondary">{{ question.header }}</span>
            <span class="question-text fw-medium">{{ question.question }}</span>
            <span class="orphaned-tag ms-auto">{{ hasCachedAnswer(question.question) ? 'Not delivered' : 'Not answered' }}</span>
          </div>

          <!-- Options list (if any) -->
          <div v-if="question.options && question.options.length > 0" class="options-list">
            <div
              v-for="(option, oIndex) in question.options"
              :key="oIndex"
              class="option-item orphaned form-check"
              :class="{ 'was-selected': isOrphanedOptionSelected(question, option.label) }"
            >
              <input
                v-if="question.multiSelect"
                type="checkbox"
                class="form-check-input"
                disabled
                :checked="isOrphanedOptionSelected(question, option.label)"
              >
              <input
                v-else
                type="radio"
                class="form-check-input"
                disabled
                :checked="isOrphanedOptionSelected(question, option.label)"
              >
              <label class="form-check-label">
                <span class="option-label">{{ option.label }}</span>
                <span v-if="option.description" class="option-description text-muted d-block small">
                  {{ option.description }}
                </span>
              </label>
            </div>

            <!-- "Other" option -->
            <div
              class="option-item orphaned form-check other-option"
              :class="{ 'was-selected': isOrphanedOtherSelected(question) }"
            >
              <input
                v-if="question.multiSelect"
                type="checkbox"
                class="form-check-input"
                disabled
                :checked="isOrphanedOtherSelected(question)"
              >
              <input
                v-else
                type="radio"
                class="form-check-input"
                disabled
                :checked="isOrphanedOtherSelected(question)"
              >
              <label class="form-check-label">
                <span class="option-label">Other</span>
              </label>
              <div v-if="isOrphanedOtherSelected(question) && getOrphanedOtherText(question)" class="orphaned-other-display mt-1">
                {{ getOrphanedOtherText(question) }}
              </div>
            </div>
          </div>

          <!-- Free-text only (no options) -->
          <div v-else class="orphaned-other-display">
            Free-text response was requested — no preset options.
          </div>
        </div>
      </div>
      <div v-else class="alert alert-info mb-0">
        No questions to display.
      </div>
    </template>

    <!-- Read-only mode: Show completed answers -->
    <template v-else-if="isCompleted">
      <div v-if="hasAnswers" class="answers-summary">
        <div v-for="(answer, question) in completedAnswers" :key="question" class="answer-item mb-2">
          <div class="answer-question text-muted small">{{ question }}</div>
          <div class="answer-value fw-medium">{{ answer }}</div>
          <!-- #2483: the owner's note, plain text only (text interpolation, never v-html / markdown) -->
          <div v-if="noteFor(question)" class="answer-note small text-muted" data-testid="answer-note">Note: {{ noteFor(question) }}</div>
        </div>
      </div>
      <div v-else class="text-muted small">
        No answers recorded.
      </div>
    </template>

    <!-- Interactive mode: Show questions with selectable options -->
    <template v-else>
      <div v-if="questions.length > 0" class="questions-container">
        <div v-for="(question, qIndex) in questions" :key="qIndex" class="question-block mb-3">
          <!-- Question Header/Label -->
          <div class="question-header d-flex align-items-center gap-2 mb-2">
            <span v-if="question.header" class="badge bg-secondary">{{ question.header }}</span>
            <span class="question-text fw-medium">{{ question.question }}</span>
          </div>

          <!-- Options -->
          <div class="options-list">
            <div
              v-for="(option, oIndex) in question.options"
              :key="oIndex"
              class="option-item form-check"
              :class="{ 'selected': isSelected(qIndex, option.label) }"
            >
              <!-- Multi-select uses checkboxes -->
              <input
                v-if="question.multiSelect"
                type="checkbox"
                class="form-check-input"
                :id="`q${qIndex}-opt${oIndex}`"
                :checked="isSelected(qIndex, option.label)"
                :disabled="disabled"
                @change="toggleOption(qIndex, option.label)"
              >
              <!-- Single-select uses radio buttons -->
              <input
                v-else
                type="radio"
                class="form-check-input"
                :id="`q${qIndex}-opt${oIndex}`"
                :name="`question-${qIndex}`"
                :checked="isSelected(qIndex, option.label)"
                :disabled="disabled"
                @change="selectOption(qIndex, option.label)"
              >
              <label class="form-check-label" :for="`q${qIndex}-opt${oIndex}`">
                <span class="option-label">{{ option.label }}</span>
                <span v-if="option.description" class="option-description text-muted d-block small">
                  {{ option.description }}
                </span>
              </label>
            </div>

            <!-- "Other" option with free-text input -->
            <div class="option-item form-check other-option">
              <input
                v-if="question.multiSelect"
                type="checkbox"
                class="form-check-input"
                :id="`q${qIndex}-other`"
                :checked="hasOtherSelected(qIndex)"
                :disabled="disabled"
                @change="toggleOther(qIndex)"
              >
              <input
                v-else
                type="radio"
                class="form-check-input"
                :id="`q${qIndex}-other`"
                :name="`question-${qIndex}`"
                :checked="hasOtherSelected(qIndex)"
                :disabled="disabled"
                @change="selectOther(qIndex)"
              >
              <label class="form-check-label" :for="`q${qIndex}-other`">
                <span class="option-label">Other</span>
              </label>
              <!-- Free-text input for "Other" -->
              <div v-if="hasOtherSelected(qIndex)" class="other-input mt-2">
                <input
                  type="text"
                  class="form-control form-control-sm"
                  :value="otherTexts[qIndex] || ''"
                  :maxlength="MAX_OTHER_CHARS"
                  placeholder="Enter your custom answer..."
                  :disabled="disabled"
                  @input="updateOtherText(qIndex, $event.target.value)"
                >
              </div>
            </div>
          </div>

          <!-- Optional note (#2483): collapsed until used so it never pushes the options down -->
          <div class="question-note mt-2">
            <button
              v-if="!noteOpen(qIndex)"
              type="button"
              class="btn btn-link btn-sm p-0 note-toggle"
              data-testid="question-note-toggle"
              :aria-controls="`q${qIndex}-note`"
              aria-expanded="false"
              :disabled="disabled"
              @click="openNotes[qIndex] = true"
            >+ Add a note</button>
            <template v-else>
              <label :for="`q${qIndex}-note`" class="form-label small text-muted mb-1">Note for the agent (optional)</label>
              <textarea
                :id="`q${qIndex}-note`"
                class="form-control form-control-sm"
                rows="2"
                :maxlength="NOTE_MAX"
                placeholder="Qualify your choice"
                data-testid="question-note"
                :value="notes[qIndex] || ''"
                :disabled="disabled"
                @input="updateNote(qIndex, $event.target.value)"
              />
              <div class="note-count small text-muted text-end">{{ (notes[qIndex] || '').length }}/{{ NOTE_MAX }}</div>
            </template>
          </div>
        </div>
      </div>

      <!-- Empty state if no questions -->
      <div v-else class="alert alert-info mb-0">
        No questions to display.
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, toRef } from 'vue'
import { useToolStatus } from '@/composables/useToolStatus'
import { buildQuestionAnnotations, buildQuestionAnswer, NOTE_MAX, OTHER } from '@/utils/permissionAnswer'
import { MAX_OTHER_CHARS, emptyQuestionDraft, normalizeQuestionDraft } from '@/utils/drafts'
import { useDraftStore } from '@/stores/drafts'
import { useSessionStore } from '@/stores/session'

const props = defineProps({
  toolCall: {
    type: Object,
    required: true
  },
  // Issue #412: Allow disabling all inputs during submission
  disabled: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['answer'])

const { isOrphaned } = useToolStatus(toRef(props, 'toolCall'))

// Check if tool is completed (has result)
const isCompleted = computed(() => {
  return props.toolCall.status === 'completed' || props.toolCall.result != null
})

// Get answers from completed result
const completedAnswers = computed(() => {
  if (!isCompleted.value) return {}

  // Issue #1774: primary source, persisted independent of `.input` churn.
  if (props.toolCall.answers && Object.keys(props.toolCall.answers).length > 0) {
    return props.toolCall.answers
  }

  // Try to get answers from result
  const result = props.toolCall.result
  if (result?.content) {
    // Result content might be a string or object
    if (typeof result.content === 'object' && result.content.answers) {
      return result.content.answers
    }
    // Try parsing if it's a string
    if (typeof result.content === 'string') {
      try {
        const parsed = JSON.parse(result.content)
        if (parsed.answers) return parsed.answers
      } catch {
        // Not JSON, ignore
      }
    }
  }

  // Fallback: try to get from input if answers were merged
  const input = props.toolCall.input || {}
  if (input.answers) {
    return input.answers
  }

  return {}
})

const hasAnswers = computed(() => {
  return Object.keys(completedAnswers.value).length > 0
})

// Parse questions from toolCall input
const questions = computed(() => {
  const input = props.toolCall.input || {}
  return input.questions || []
})

// Orphaned branch helpers — answers persisted in input.answers before interrupt
const cachedAnswers = computed(() => props.toolCall.input?.answers || {})
const hasCachedAnswer = (qText) => qText in cachedAnswers.value
const cachedAnswerFor = (qText) => cachedAnswers.value[qText]

// Returns true when a preset option label was included in the cached answer
function isOrphanedOptionSelected(question, label) {
  const cached = cachedAnswerFor(question.question)
  if (!cached) return false
  if (question.multiSelect) {
    return cached.split(', ').includes(label)
  }
  return cached === label
}

// Returns true when the cached answer does not match any preset option (i.e. "Other" was used)
function isOrphanedOtherSelected(question) {
  const cached = cachedAnswerFor(question.question)
  if (!cached) return false
  const optionLabels = (question.options || []).map(o => o.label)
  if (question.multiSelect) {
    return cached.split(', ').some(p => !optionLabels.includes(p))
  }
  return !optionLabels.includes(cached)
}

// Returns the free-text portion of a cached answer (the part that wasn't a preset option)
function getOrphanedOtherText(question) {
  const cached = cachedAnswerFor(question.question)
  if (!cached) return ''
  const optionLabels = (question.options || []).map(o => o.label)
  if (question.multiSelect) {
    return cached.split(', ').filter(p => !optionLabels.includes(p)).join(', ')
  }
  return optionLabels.includes(cached) ? '' : cached
}

// Issue #2520: the in-progress answer is the canonical question draft {selections, otherTexts, notes} (keyed by question
// index) of the shared draft store, so it survives unmounting and is the same one the Portfolio turn panel shows.
// selections[i]: label (single) | label[] (multi) | OTHER ("Other" chosen, text in otherTexts[i]). Without a session or request
// id (standalone use) it falls back to a component-local draft.
const sessionStore = useSessionStore()
const drafts = useDraftStore()
const localDraft = ref(emptyQuestionDraft())
const draftSid = computed(() => sessionStore.currentSessionId)
const draftRid = computed(() => props.toolCall.permissionRequestId)
const bound = computed(() => !!(draftSid.value && draftRid.value))
const draft = computed(() => (bound.value ? drafts.question(draftSid.value, draftRid.value) : localDraft.value))
const selections = computed(() => draft.value.selections)
const otherTexts = computed(() => draft.value.otherTexts)
const notes = computed(() => draft.value.notes)
function edit(fn) {
  const d = draft.value
  const next = { selections: { ...d.selections }, otherTexts: { ...d.otherTexts }, notes: { ...d.notes } }
  fn(next)
  if (bound.value) drafts.setQuestion(draftSid.value, draftRid.value, next)
  else localDraft.value = normalizeQuestionDraft(next) || emptyQuestionDraft()
}

// Which note fields are expanded (a note with text always is)
const openNotes = ref({})
const noteOpen = (qIndex) => !!openNotes.value[qIndex] || !!(notes.value[qIndex] || '').trim()

// Note of an answered question, from the annotations the answer was sent with (toolCall.annotations / input.annotations)
const noteFor = (question) => {
  const n = (props.toolCall.annotations || props.toolCall.input?.annotations)?.[question]?.notes
  return typeof n === 'string' ? n.trim() : ''
}

// Check if an option is selected
function isSelected(qIndex, label) {
  const selection = selections.value[qIndex]
  if (Array.isArray(selection)) {
    return selection.includes(label)
  }
  return selection === label
}

// Check if "Other" is selected
function hasOtherSelected(qIndex) {
  const selection = selections.value[qIndex]
  if (Array.isArray(selection)) {
    return selection.includes(OTHER)
  }
  return selection === OTHER
}

// Single-select: select an option
function selectOption(qIndex, label) {
  edit((d) => { d.selections[qIndex] = label })
  emitAnswers()
}

// Single-select: select "Other"
function selectOther(qIndex) {
  edit((d) => { d.selections[qIndex] = OTHER })
  emitAnswers()
}

// Multi-select: toggle an option
function toggleOption(qIndex, label) {
  toggleMulti(qIndex, label)
}

// Multi-select: toggle "Other"
function toggleOther(qIndex) {
  toggleMulti(qIndex, OTHER)
}

function toggleMulti(qIndex, label) {
  edit((d) => {
    const cur = Array.isArray(d.selections[qIndex]) ? [...d.selections[qIndex]] : []
    const at = cur.indexOf(label)
    if (at === -1) cur.push(label)
    else cur.splice(at, 1)
    d.selections[qIndex] = cur
  })
  emitAnswers()
}

// Update "Other" text
function updateOtherText(qIndex, text) {
  edit((d) => { d.otherTexts[qIndex] = text })
  emitAnswers()
}

function updateNote(qIndex, text) {
  edit((d) => { d.notes[qIndex] = text })
}

// Build and emit answers object
function emitAnswers() {
  const answers = buildQuestionAnswer(questions.value, selections.value, otherTexts.value)

  emit('answer', answers)
}

// Computed: check if all questions have answers
const allQuestionsAnswered = computed(() => {
  return questions.value.every((q, index) => {
    const selection = selections.value[index]

    if (q.multiSelect) {
      if (!Array.isArray(selection) || selection.length === 0) {
        return false
      }
      // If "Other" is selected, check that text is provided
      if (selection.includes(OTHER) && !otherTexts.value[index]) {
        return false
      }
    } else {
      if (!selection) {
        return false
      }
      // If "Other" is selected, check that text is provided
      if (selection === OTHER && !otherTexts.value[index]) {
        return false
      }
    }

    return true
  })
})

// Standardized tool handler computed properties
const summary = computed(() => {
  const count = questions.value.length
  return count > 0 ? `Question (${count})` : 'Question'
})

const params = computed(() => ({ questions: questions.value.map(q => q.question) }))

const result = computed(() => props.toolCall.result || null)

// Expose for parent component
defineExpose({
  allQuestionsAnswered,
  getAnswers: () => buildQuestionAnswer(questions.value, selections.value, otherTexts.value),
  getAnnotations: () => buildQuestionAnnotations(questions.value, notes.value),
  summary,
  params,
  result
})
</script>

<style scoped>
.ask-user-question-handler {
  padding: 0.5rem;
}

/* Read-only answers display */
.answers-summary {
  background: var(--tool-bg, #f8fafc);
  border: 1px solid var(--tool-border, #e2e8f0);
  border-radius: var(--tool-radius, 4px);
  padding: 0.75rem;
}

.answer-item {
  padding-bottom: 0.5rem;
  border-bottom: 1px solid var(--tool-border, #e2e8f0);
}

.answer-item:last-child {
  padding-bottom: 0;
  border-bottom: none;
  margin-bottom: 0 !important;
}

.answer-question {
  font-size: var(--tool-code-font-size, 11px);
}

.answer-note {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.note-toggle {
  font-size: 12px;
}

.answer-value {
  color: #0d6efd;
}

/* Interactive questions display */
.question-block {
  background: var(--tool-bg, #f8fafc);
  border: 1px solid var(--tool-border, #e2e8f0);
  border-radius: var(--tool-radius, 4px);
  padding: 1rem;
}

.question-header {
  border-bottom: 1px solid var(--tool-border, #e2e8f0);
  padding-bottom: 0.5rem;
  margin-bottom: 0.75rem;
}

.question-text {
  color: var(--bs-body-color);
  font-size: var(--tool-font-size, 13px);
}

.options-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.option-item {
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--tool-border, #e2e8f0);
  border-radius: var(--tool-radius, 4px);
  background: var(--bs-body-bg);
  transition: all 0.15s ease;
}

.option-item:hover {
  background: var(--bs-secondary-bg);
  border-color: #0d6efd;
}

.option-item.selected {
  background: rgba(59, 130, 246, 0.15);
  border-color: #0d6efd;
}

.option-label {
  font-weight: 500;
  color: var(--bs-body-color);
}

.option-description {
  margin-top: 0.25rem;
  line-height: 1.4;
}

.other-option {
  border-style: dashed;
}

.other-input {
  margin-left: 1.5rem;
}

.form-check-input {
  cursor: pointer;
}

.form-check-label {
  cursor: pointer;
  width: 100%;
}

/* Orphaned state */
.question-block.orphaned {
  border-style: dashed;
  border-color: rgba(148, 163, 184, 0.4);
  opacity: 0.92;
}

.question-block.orphaned .question-text {
  color: var(--bs-secondary-color, #6c757d);
}

.orphaned-tag {
  background: rgba(148, 163, 184, 0.18);
  color: var(--bs-secondary-color, #6c757d);
  border: 1px solid rgba(148, 163, 184, 0.35);
  font-size: 10px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 10px;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  white-space: nowrap;
}

.option-item.orphaned {
  background: transparent;
  border-color: rgba(148, 163, 184, 0.25);
  color: var(--bs-secondary-color, #6c757d);
  cursor: default;
  pointer-events: none;
  transition: none;
}

.option-item.orphaned:hover {
  background: transparent;
  border-color: rgba(148, 163, 184, 0.25);
}

.option-item.orphaned .form-check-input {
  opacity: 0.5;
  cursor: default;
}

.option-item.orphaned .option-label {
  color: var(--bs-body-color);
  opacity: 0.85;
}

.option-item.orphaned .form-check-label {
  cursor: default;
}

.option-item.orphaned.was-selected {
  background: rgba(148, 163, 184, 0.10);
  border-color: rgba(148, 163, 184, 0.5);
  border-style: solid;
}

.option-item.orphaned.was-selected .option-label::after {
  content: " — selected before interrupt";
  color: var(--bs-secondary-color, #6c757d);
  font-size: 11px;
  font-style: italic;
  font-weight: 400;
}

.orphaned-other-display {
  margin-top: 0.375rem;
  margin-left: 1.5rem;
  padding: 0.25rem 0.5rem;
  background: rgba(148, 163, 184, 0.10);
  border: 1px solid rgba(148, 163, 184, 0.3);
  border-radius: 3px;
  font-style: italic;
  color: var(--bs-secondary-color, #6c757d);
  font-size: 12px;
}
</style>
