<template>
  <div class="app-section" data-testid="summarizer-settings">
    <SettingsToolbar title="Summarizer" :show-save-cancel="false" />
    <div class="section-body">
      <p v-if="store.statusError" class="alert alert-danger py-2 small" role="alert">{{ store.statusError }}</p>
      <p v-else-if="!status" class="text-muted small" role="status">Loading…</p>
      <template v-else>
        <p class="text-muted small">
          Summaries are written by hidden agent sessions in a system project, so every model call uses the app's normal launch, Docker, proxy and credential
          handling. The sessions have no tools, MCP servers, hooks, settings files, relay or added directories, and a permission mode that refuses instead of asking.
          Each job resets its session first, so the latest job stays inspectable until the next one. Resets write no archive and no distilled history.
        </p>

        <div class="form-check form-switch mb-3">
          <input id="sum-enabled" class="form-check-input" type="checkbox" role="switch" :checked="status.enabled" :disabled="busy" data-testid="summarizer-enabled" @change="save({ enabled: $event.target.checked })">
          <label class="form-check-label" for="sum-enabled">Enable the summarizer</label>
          <div class="form-text">Off by default. Turning it off stops the sessions and keeps their data.</div>
          <div class="form-text fw-semibold" data-testid="summarizer-privacy">
            One summarizer sees text from every project that has not opted out: the starting message, the final message and the tool-call summaries of each
            finished turn. A session routed to another provider sends its text to the summarizer's model as well. Opt out per project (Edit Project) or per
            session, template or profile (Features: Keep out of the summarizer); it applies to the next finished turn.
          </div>
        </div>

        <div class="form-check form-switch mb-3">
          <input id="sum-use" class="form-check-input" type="checkbox" role="switch" :checked="status.use_headlines" :disabled="busy" aria-describedby="sum-use-figures" data-testid="summarizer-use-headlines" @change="save({ use_headlines: $event.target.checked })">
          <label class="form-check-label" for="sum-use">Use summary headlines</label>
          <div class="form-text">
            Off by default. Unread on At a Glance, “Since you last looked” and the turn panel's recent turns show the summary headline (marked
            auto-generated) instead of the first sentence of the report; the turn panel also lists what changed. Display only: the rule-based headline stays
            stored and is used whenever a turn has no usable summary. It works whether or not the summarizer is running: stored summaries keep showing.
          </div>
          <div id="sum-use-figures" class="form-text fw-semibold" data-testid="summarizer-figures">{{ figures }}</div>
        </div>

        <p v-if="status.limit_reached" class="alert alert-warning py-2 small" role="status" data-testid="summarizer-limit-notice">
          The daily limit of {{ status.daily_limit }} jobs is reached ({{ status.jobs_today }} today). Rule-based headlines are used until the next local day.
        </p>
        <div class="mb-3">
          <label class="form-label" for="sum-limit">Daily job limit</label>
          <input id="sum-limit" class="form-control form-control-sm sum-limit" type="number" min="1" max="100000" step="1" :value="status.daily_limit" :disabled="busy"
                 data-testid="summarizer-limit" @change="saveLimit($event)">
          <div class="form-text">Jobs per local day ({{ status.jobs_today }} so far today). Default 500. Failed jobs count, skipped ones do not.</div>
        </div>

        <div class="mb-3">
          <label class="form-label" for="sum-count">Sessions</label>
          <select id="sum-count" class="form-select form-select-sm sum-count" :value="status.session_count" :disabled="busy" data-testid="summarizer-count" @change="save({ session_count: Number($event.target.value) })">
            <option v-for="n in [1, 2, 3]" :key="n" :value="n">{{ n }}</option>
          </select>
          <div class="form-text">One to three long-lived sessions run jobs one at a time.</div>
        </div>

        <div class="form-check form-switch mb-3">
          <input id="sum-show" class="form-check-input" type="checkbox" role="switch" :checked="status.show_project" :disabled="busy" data-testid="summarizer-show" @change="save({ show_project: $event.target.checked })">
          <label class="form-check-label" for="sum-show">Show summarizer project</label>
          <div class="form-text">
            Debug view. The project and its sessions appear in the Portfolio, marked System, and open in the turn panel and the session view with the exact
            message, structured result, errors, tokens and time of the latest job. They stay out of At a Glance, Follow-ups, the badge, notifications and agents' tools either way.
          </div>
        </div>

        <h2 class="h6">Sessions</h2>
        <p v-if="!status.sessions.length" class="text-muted small" data-testid="summarizer-no-sessions">No sessions yet. They are created when the summarizer is turned on.</p>
        <ul v-else class="list-unstyled small" data-testid="summarizer-sessions">
          <li v-for="s in status.sessions" :key="s.session_id">
            <b>{{ s.name }}</b> · {{ s.active ? s.state : 'not running (above the session count)' }}<span v-if="s.is_processing"> · working</span>
          </li>
        </ul>
        <p class="small mb-2">
          <router-link to="/settings/summarizer-comparison" data-testid="summarizer-comparison-link">Open the summary comparison</router-link>
        </p>
        <p class="small mb-2">
          <router-link v-if="status.template_id" :to="`/settings/template/${status.template_id}/general`" data-testid="summarizer-template-link">Edit the template</router-link>
          <span v-else class="text-muted">The Summarizer template is created when the summarizer is turned on.</span>
          <span class="text-muted"> (prompt, model and schema; the default model is claude-haiku-5-5)</span>
        </p>

        <div v-if="status.enabled" class="mt-3">
          <button type="button" class="btn btn-outline-secondary btn-sm" :disabled="busy || testing" data-testid="summarizer-test" @click="sendTest">
            {{ testing ? 'Sending…' : 'Send a test job' }}
          </button>
          <span v-if="testNote" class="small ms-2" role="status" data-testid="summarizer-test-note">{{ testNote }}</span>
          <div class="form-text">Sends a sample report to a free summarizer session. This calls the model once.</div>
        </div>
        <p v-if="error" class="alert alert-danger py-2 small mt-3" role="alert">{{ error }}</p>
      </template>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useSummarizerStore } from '@/stores/summarizer'
import SettingsToolbar from '../SettingsToolbar.vue'

// Issue #2723: each control applies at once (no restart); the server starts or stops the sessions and the
// project appears in or leaves the Portfolio through the normal project / session events.
const store = useSummarizerStore()
const status = computed(() => store.status)
const busy = ref(false)
const testing = ref(false)
const error = ref('')
const testNote = ref('')

async function save(patch) {
  busy.value = true
  error.value = ''
  try {
    await store.saveSettings(patch)
  } catch (e) {
    error.value = e?.message || 'Could not save'
    await store.loadStatus()
  } finally {
    busy.value = false
  }
}

async function saveLimit(event) {
  const value = Number(event.target.value)
  if (!Number.isInteger(value) || value < 1 || value > 100000) {
    error.value = 'The daily limit must be a whole number from 1 to 100000'
    event.target.value = status.value.daily_limit
    return
  }
  await save({ daily_limit: value })
}

async function sendTest() {
  testing.value = true
  error.value = ''
  testNote.value = ''
  try {
    await store.sendTestJob()
    testNote.value = 'Queued. Open the project in the Portfolio (debug view) to see the job.'
  } catch (e) {
    error.value = e?.data?.detail || e?.message || 'Could not send the test job'
  } finally {
    testing.value = false
    store.loadStatus()
  }
}

// Issue #2732: shadow-mode figures next to the switch (last 90 days); they inform and never block the switch.
const FIGURES_DAYS = 90
const pct = (x) => `${Math.round(x * 100)}%`
const figures = computed(() => {
  const s = store.stats
  if (!s) return store.statsError ? 'Shadow-mode figures are unavailable.' : 'Loading shadow-mode figures…'
  const jobs = s.totals?.jobs ?? 0
  const good = s.good_share === null || s.good_share === undefined ? 'no Good share yet' : `${pct(s.good_share)} Good`
  const failed = jobs ? `${pct((s.totals.failed ?? 0) / jobs)} of jobs failed` : 'no jobs yet'
  return `Shadow mode, last ${FIGURES_DAYS} days: ${s.marked ?? 0} marked, ${good}, ${failed}. Suggested before turning it on: about 100 marked, 90% Good, under 5% failed.`
})

onMounted(() => { store.loadStatus(); store.loadStats(FIGURES_DAYS) })
</script>

<style scoped>
.app-section { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
.section-body { flex: 1; padding: 20px; overflow-y: auto; max-width: 760px; }
.sum-count { width: 6rem; }
.sum-limit { width: 8rem; }
@media (pointer: coarse) {
  .btn, .form-select { min-height: 44px; }
  /* The 44 px target is a transparent hit area on the label (also covers the switch); the switch keeps its size. */
  .form-switch .form-check-label { position: relative; display: inline-block; }
  .form-switch .form-check-label::before { content: ''; position: absolute; top: -10px; bottom: -10px; right: 0; left: -2.5em; }
}
</style>
