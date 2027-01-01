<template>
  <div class="settings-section">
    <SettingsToolbar title="Guide: one triage agent for several projects" :show-save-cancel="false" />
    <div class="guide-body" data-testid="reach-guide">
      <p class="lead-text">
        Split your work into projects, one per overseer, and keep one triage agent that tells the right overseer about new and closed tickets.
        This page sets it up step by step. Nothing here changes unless you press the button or follow the steps yourself.
      </p>

      <h2>The setup</h2>
      <div class="table-wrap">
        <table class="guide-table" data-testid="reach-guide-table">
          <caption class="visually-hidden">Sessions of the triage setup and their settings</caption>
          <thead>
            <tr><th scope="col">Session</th><th scope="col">Project</th><th scope="col">Reach</th><th scope="col">Reachable by</th></tr>
          </thead>
          <tbody>
            <tr><td>Triage</td><td>Ops</td><td>Global tree</td><td>Anyone allowed</td></tr>
            <tr><td>Alerts overseer (parent: Triage)</td><td>Alerts</td><td>Global tree</td><td>Anyone allowed</td></tr>
            <tr><td>Security review overseer (parent: Triage)</td><td>Reviews</td><td>Global tree</td><td>Own tree, without siblings</td></tr>
            <tr><td>Ticket session (parent: its overseer)</td><td>Alerts</td><td>Project tree</td><td>Own project tree</td></tr>
          </tbody>
        </table>
      </div>

      <h2>Step by step</h2>
      <ol class="steps">
        <li>Create one project for the triage agent and one for each overseer (for example Ops, Alerts, Reviews).</li>
        <li>Create the triage agent in its project. Open its settings, <strong>Reach</strong>: choose <strong>Global tree</strong>.</li>
        <li>Create each overseer in its own project with Reach <strong>Global tree</strong>. For sensitive work (the security reviews) also set <strong>Reachable by</strong> to <strong>Own tree</strong> and switch <strong>Include siblings</strong> off, so only its parent and children can write to it.</li>
        <li>Give each overseer its parent: open the overseer's manage dialog, choose <strong>Move to new parent…</strong> and pick the triage agent. The picker lists every project.</li>
        <li>Tickets worked on by an overseer are sessions in the overseer's own project, with Reach <strong>Project tree</strong> and Reachable by <strong>Own project tree</strong>.</li>
      </ol>

      <h2>How it runs</h2>
      <ol class="steps">
        <li>Triage finds a new alert ticket and messages <code>alerts/overseer</code>.</li>
        <li>The overseer creates a ticket session in its own project.</li>
        <li>Triage sees the ticket close and tells the overseer, which disposes of the session.</li>
      </ol>

      <h2>Good to know</h2>
      <ul class="notes">
        <li>Messages between projects carry the address <code>project/agent</code> and are labelled with where they come from. They are never your instructions.</li>
        <li>An agent that reads tickets, mail or web pages can be misled by them. The wider the Reach, the more agents that text can steer.</li>
        <li>An agent can send at most 30 messages per hour to agents in other projects (Settings, Features). Halt and pivot stay inside a project.</li>
        <li>Deleting or disposing of a session never crosses a project edge: its children in other projects keep running and become top-level sessions.</li>
        <li>Only you can set a parent in another project. Agents cannot.</li>
      </ul>

      <h2>Example templates</h2>
      <p>Two templates, <strong>Triage (example)</strong> and <strong>Overseer (example)</strong>, with the settings above. They are created only when you press the button; existing templates are never changed.</p>
      <button type="button" class="btn btn-primary guide-btn" data-testid="reach-guide-create" :disabled="busy" @click="create">
        Create the example templates
      </button>
      <p v-if="result" class="result" role="status" data-testid="reach-guide-result">{{ result }}</p>
      <p v-if="failure" class="result text-danger" role="alert">{{ failure }}</p>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import SettingsToolbar from '../SettingsToolbar.vue'
import { api } from '@/utils/api'
import { useTemplateStore } from '@/stores/template'

const templateStore = useTemplateStore()
const busy = ref(false)
const result = ref('')
const failure = ref('')

async function create() {
  busy.value = true
  result.value = ''
  failure.value = ''
  try {
    const out = await api.post('/api/templates/examples', {})
    const parts = []
    if (out.created?.length) parts.push(`Created: ${out.created.join(', ')}.`)
    if (out.skipped?.length) parts.push(`Already there, left as they are: ${out.skipped.join(', ')}.`)
    result.value = parts.join(' ')
    await templateStore.fetchTemplates()
  } catch (e) {
    failure.value = e?.message || 'The templates could not be created.'
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.settings-section { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
.guide-body { flex: 1; overflow-y: auto; padding: 20px; max-width: 860px; font-size: 14px; line-height: 1.6; }
.lead-text { color: var(--bs-secondary-color); }
h2 { font-size: 15px; font-weight: 600; margin: 22px 0 8px; color: var(--bs-emphasis-color); }
.table-wrap { overflow-x: auto; }
.guide-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.guide-table th, .guide-table td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--bs-border-color); }
.guide-table th { color: var(--bs-secondary-color); font-weight: 600; }
.steps, .notes { padding-left: 20px; }
.steps li, .notes li { margin-bottom: 6px; }
code { font-size: 12px; }
.guide-btn { min-height: 44px; }
.result { margin-top: 10px; font-size: 13px; }
</style>
