<template>
  <div class="reach-picker" data-testid="reach-picker">
    <section v-for="kind in kinds" :key="kind.key" class="picker-block" :data-testid="`picker-${kind.key}`">
      <div class="picker-head">{{ kind.title }}</div>
      <ul v-if="entries[kind.key].length" class="chips">
        <li v-for="e in entries[kind.key]" :key="e.id" class="chip" :class="{ missing: e.missing }">
          <span class="chip-label">{{ e.label }}</span>
          <span v-if="e.missing" class="chip-flag">deleted, ignored</span>
          <button
            type="button"
            class="chip-remove"
            :disabled="disabled"
            :aria-label="`Remove ${e.label}`"
            :data-testid="`remove-${kind.key}-${e.id}`"
            @click="remove(kind.key, e.id)"
          >✕</button>
        </li>
      </ul>
      <p v-else class="picker-empty">None chosen.</p>
      <select
        class="form-select form-select-sm picker-add"
        :disabled="disabled"
        :aria-label="kind.addLabel"
        :data-testid="`add-${kind.key}`"
        @change="add(kind.key, $event)"
      >
        <option value="">{{ kind.addLabel }}</option>
        <template v-if="kind.key === 'sessions'">
          <optgroup v-for="g in sessionChoices" :key="g.project" :label="g.project">
            <option v-for="s in g.items" :key="s.id" :value="s.id">{{ s.label }}</option>
          </optgroup>
        </template>
        <template v-else>
          <option v-for="c in choices[kind.key]" :key="c.id" :value="c.id">{{ c.label }}</option>
        </template>
      </select>
    </section>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { agentAddress } from '@/utils/reachAddress'

// The Selected picker of Reach (issue #2745): sessions, projects and global groups. A chosen entry that no longer
// exists stays visible, flagged as ignored, until the owner removes it.
const props = defineProps({
  value: { type: Object, default: null },
  disabled: { type: Boolean, default: false },
})
const emit = defineEmits(['update:value'])

const sessionStore = useSessionStore()
const projectStore = useProjectStore()
const groupStore = useGlobalGroupsStore()

const kinds = [
  { key: 'sessions', title: 'Sessions', addLabel: 'Add a session…' },
  { key: 'projects', title: 'Projects (all their sessions)', addLabel: 'Add a project…' },
  { key: 'global_groups', title: 'Global groups (all their sessions)', addLabel: 'Add a global group…' },
]

const chosen = computed(() => ({
  sessions: props.value?.sessions || [],
  projects: props.value?.projects || [],
  global_groups: props.value?.global_groups || [],
}))

const projectList = computed(() => projectStore.orderedProjects)
const sessionList = computed(() =>
  Array.from(sessionStore.sessions.values()).filter((s) => !s.is_ephemeral && !s.system_kind))

const choices = computed(() => ({
  projects: projectList.value.map((p) => ({ id: p.project_id, label: p.name })),
  global_groups: groupStore.groups.map((g) => ({ id: g.group_id, label: g.name })),
}))

const sessionChoices = computed(() =>
  projectList.value
    .map((p) => ({
      project: p.name,
      items: sessionList.value
        .filter((s) => s.project_id === p.project_id)
        .map((s) => ({ id: s.session_id, label: s.name || s.session_id })),
    }))
    .filter((g) => g.items.length))

const entries = computed(() => {
  const sessions = new Map(sessionList.value.map((s) => [s.session_id, s]))
  const projects = new Map(projectList.value.map((p) => [p.project_id, p]))
  const groups = new Map(groupStore.groups.map((g) => [g.group_id, g]))
  const groupsKnown = groupStore.groups.length > 0 || groupStore.status === 'loaded'
  return {
    sessions: chosen.value.sessions.map((id) => {
      const s = sessions.get(id)
      return s ? { id, label: agentAddress(s, projectList.value), missing: false } : { id, label: id, missing: true }
    }),
    projects: chosen.value.projects.map((id) => {
      const p = projects.get(id)
      return p ? { id, label: p.name, missing: false } : { id, label: id, missing: true }
    }),
    global_groups: chosen.value.global_groups.map((id) => {
      const g = groups.get(id)
      return g ? { id, label: g.name, missing: false } : { id, label: id, missing: groupsKnown }
    }),
  }
})

function emitNext(next) {
  const empty = !next.sessions.length && !next.projects.length && !next.global_groups.length
  emit('update:value', empty ? null : next)
}

function add(key, event) {
  const id = event.target.value
  event.target.value = ''
  if (!id || chosen.value[key].includes(id)) return
  emitNext({ ...chosen.value, [key]: [...chosen.value[key], id] })
}

function remove(key, id) {
  emitNext({ ...chosen.value, [key]: chosen.value[key].filter((x) => x !== id) })
}
</script>

<style scoped>
.reach-picker {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.picker-head {
  font-size: 12px;
  font-weight: 600;
  color: var(--bs-secondary-color);
  margin-bottom: 4px;
}

.chips {
  list-style: none;
  padding: 0;
  margin: 0 0 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 0 4px 0 10px;
  border: 1px solid var(--bs-border-color);
  border-radius: 999px;
  background: var(--bs-tertiary-bg);
  font-size: 12px;
  max-width: 100%;
}

.chip.missing {
  border-style: dashed;
  opacity: 0.8;
}

.chip-label {
  overflow-wrap: anywhere;
  color: var(--bs-emphasis-color);
}

.chip-flag {
  color: var(--bs-secondary-color);
  font-size: 11px;
}

.chip-remove {
  width: 44px;
  height: 44px;
  border: 0;
  background: transparent;
  color: var(--bs-secondary-color);
  border-radius: 999px;
  cursor: pointer;
}

.chip-remove:hover,
.chip-remove:focus-visible {
  color: var(--bs-danger);
}

.picker-empty {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--bs-secondary-color);
}

.picker-add {
  min-height: 44px;
  max-width: 420px;
}
</style>
