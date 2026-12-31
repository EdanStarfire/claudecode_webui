<template>
  <div class="ssb" data-testid="summarizer-session-bar">
    <div class="ssb-row">
      <span class="ssb-badge">SYSTEM</span>
      <span class="ssb-text">Summarizer session. Read-only: a typed message could mix with a job, so only start, stop, reset and restart are available.</span>
      <router-link class="ssb-link" to="/portfolio">Portfolio</router-link>
    </div>
    <div class="ssb-actions" role="group" aria-label="Summarizer session actions">
      <button v-if="stopped" type="button" class="btn btn-sm btn-outline-secondary" :disabled="busy" data-testid="ssb-start" @click="run('start')">Start</button>
      <button v-else type="button" class="btn btn-sm btn-outline-secondary" :disabled="busy" data-testid="ssb-restart" @click="run('restart')">Restart</button>
      <button v-if="!stopped" type="button" class="btn btn-sm btn-outline-secondary" :disabled="busy" data-testid="ssb-stop" @click="run('stop')">Stop</button>
      <button v-if="!armed" type="button" class="btn btn-sm btn-outline-danger" :disabled="busy" data-testid="ssb-reset" @click="armed = true">Reset…</button>
      <template v-else>
        <button type="button" class="btn btn-sm btn-danger" :disabled="busy" data-testid="ssb-reset-confirm" @click="run('reset')">Confirm reset</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" @click="armed = false">Cancel</button>
      </template>
      <span v-if="error" class="ssb-error" role="status">{{ error }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useSessionStore } from '@/stores/session'

// Issue #2723: the actions a system session keeps in the full session view (the same store actions as the Portfolio menu).
const props = defineProps({ sessionId: { type: String, required: true } })
const sessionStore = useSessionStore()
const session = computed(() => sessionStore.getSession(props.sessionId))
const stopped = computed(() => ['created', 'terminated'].includes(session.value?.state))
const busy = ref(false)
const armed = ref(false)
const error = ref('')

async function run(action) {
  busy.value = true
  error.value = ''
  armed.value = false
  try {
    const fn = { start: sessionStore.startSession, restart: sessionStore.restartSession, stop: sessionStore.terminateSession, reset: sessionStore.resetSession }[action]
    const res = await fn(props.sessionId)
    if (res?.success === false) error.value = res.error || res.detail || `Could not ${action}`
  } catch (e) {
    error.value = e?.message || `Could not ${action}`
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.ssb { padding: 8px 12px; border-top: 1px solid var(--bs-border-color); background: var(--bs-tertiary-bg); color: var(--bs-body-color); font-size: 12.5px; }
.ssb-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ssb-badge { padding: 0 7px; border: 1px solid var(--bs-primary); border-radius: 9px; font-size: 11px; font-weight: 700; color: var(--bs-primary); }
.ssb-text { flex: 1 1 240px; min-width: 0; }
.ssb-link { white-space: nowrap; }
.ssb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
.ssb-error { color: var(--bs-danger-text-emphasis, var(--bs-danger)); }
@media (pointer: coarse) { .ssb-actions .btn { min-height: 44px; min-width: 44px; } }
</style>
