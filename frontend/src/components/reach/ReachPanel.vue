<template>
  <section class="reach-panel" data-testid="reach-panel" aria-live="polite">
    <div class="panel-title">What the settings give this session</div>
    <p v-if="state === 'loading'" class="panel-note">Loading…</p>
    <p v-else-if="state === 'failed'" class="panel-note" role="alert">The list could not be loaded.</p>
    <template v-else>
      <div v-if="data.limited_by_creator" class="limit-note" data-testid="reach-limit-note">
        <span>The agent that created this session limits its Reach to what that agent could reach at the time. Only you can lift it.</span>
        <button type="button" class="btn btn-outline-secondary btn-sm lift-btn" data-testid="reach-lift-limit" :disabled="lifting" @click="lift">
          Lift the limit
        </button>
      </div>
      <div class="lists">
        <div class="list-block" data-testid="reach-can-message">
          <div class="list-head">Can message ({{ data.can_message.length }})</div>
          <ul v-if="data.can_message.length" class="reach-list">
            <li v-for="r in data.can_message" :key="r.session_id">
              <span class="r-name">{{ r.other_project ? r.address : r.name }}</span>
              <span v-if="r.other_project" class="r-project">{{ r.project_name }}</span>
            </li>
          </ul>
          <p v-else class="panel-note">No other agent.</p>
        </div>
        <div class="list-block" data-testid="reach-messaged-by">
          <div class="list-head">Can be messaged by ({{ data.messaged_by.length }})</div>
          <ul v-if="data.messaged_by.length" class="reach-list">
            <li v-for="r in data.messaged_by" :key="r.session_id">
              <span class="r-name">{{ r.other_project ? r.address : r.name }}</span>
              <span v-if="r.other_project" class="r-project">{{ r.project_name }}</span>
            </li>
          </ul>
          <p v-else class="panel-note">No other agent.</p>
        </div>
      </div>
      <p class="panel-note">Whoever writes to this session may also be answered. This is the result of the settings above and of its project; it is read on every call.</p>
    </template>
  </section>
</template>

<script setup>
import { onMounted, ref, watch } from 'vue'
import { api } from '@/utils/api'

const props = defineProps({
  sessionId: { type: String, required: true },
  // Changes when the settings were saved: the lists are read again.
  refreshKey: { type: [Number, String], default: 0 },
})

const state = ref('loading')
const data = ref({ can_message: [], messaged_by: [], limited_by_creator: false })
const lifting = ref(false)

async function load() {
  try {
    data.value = await api.get(`/api/sessions/${props.sessionId}/reach`)
    state.value = 'ready'
  } catch (e) {
    console.error('Failed to load session reach:', e)
    state.value = 'failed'
  }
}

async function lift() {
  lifting.value = true
  try {
    await api.delete(`/api/sessions/${props.sessionId}/reach/limit`)
    await load()
  } finally {
    lifting.value = false
  }
}

onMounted(load)
watch(() => [props.sessionId, props.refreshKey], load)
</script>

<style scoped>
.reach-panel {
  margin-top: 20px;
  padding: 12px;
  border: 1px solid var(--bs-border-color);
  border-radius: 8px;
  background: var(--bs-tertiary-bg);
}

.panel-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--bs-emphasis-color);
  margin-bottom: 8px;
}

.panel-note {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--bs-secondary-color);
  line-height: 1.5;
}

.limit-note {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 10px;
  padding: 8px 10px;
  border: 1px solid var(--bs-warning-border-subtle, var(--bs-border-color));
  background: var(--bs-warning-bg-subtle, transparent);
  border-radius: 6px;
  font-size: 12px;
  color: var(--bs-body-color);
}

.lift-btn {
  min-height: 44px;
}

.lists {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}

@media (max-width: 600px) {
  .lists {
    grid-template-columns: 1fr;
  }
}

.list-head {
  font-size: 12px;
  font-weight: 600;
  color: var(--bs-secondary-color);
  margin-bottom: 4px;
}

.reach-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 220px;
  overflow-y: auto;
}

.reach-list li {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  align-items: baseline;
  padding: 4px 0;
  border-bottom: 1px solid var(--bs-border-color);
  font-size: 12px;
}

.r-name {
  color: var(--bs-emphasis-color);
  overflow-wrap: anywhere;
}

.r-project {
  color: var(--bs-secondary-color);
}
</style>
