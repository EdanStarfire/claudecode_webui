<template>
  <div class="pf-rrow" :class="{ 'pf-rrow-compact': compact }" data-testid="resource-row">
    <div class="pf-rrow-main">
      <button v-if="!compact" type="button" class="pf-rrow-name" :title="`Open ${name}`" data-testid="row-open-name" @click="actions.open(resource, $event)">{{ name }}</button>
      <span v-if="thisTurn" class="pf-rrow-tag" data-testid="row-this-turn">this turn</span>
      <span v-if="!compact && fileLine" class="pf-rrow-file">{{ fileLine }}</span>
    </div>
    <div class="pf-rrow-line">
      <span class="pf-rrow-meta">
        <button
          v-if="versionCount > 1 && expandable"
          type="button" class="pf-rrow-badge" data-testid="row-versions-toggle"
          :aria-expanded="showVersions ? 'true' : 'false'" :aria-controls="`pf-vers-${resource.resource_id}`"
          :aria-label="`${showVersions ? 'Hide' : 'Show'} ${versionCount} versions of ${name}`"
          @click="showVersions = !showVersions"
        >v{{ number }}</button>
        <span v-else-if="versionCount > 1" class="pf-rrow-badge pf-rrow-badge-static">v{{ number }}</span>
        <time v-if="stamp" class="pf-rrow-time" :aria-label="`${compact ? `v${number}, ` : ''}${stamp}`">{{ stamp }}</time>
      </span>
      <span class="pf-rrow-btns" role="group" :aria-label="`Actions for ${name}`">
        <PortfolioIconButton icon="eye" :label="`Open ${name} in full view`" data-testid="row-open" @click="actions.open(resource, $event)" />
        <PortfolioIconButton icon="out" :label="`Open ${name} in a new tab`" data-testid="row-popout" @click="actions.popout(resource)" />
        <PortfolioIconButton icon="download" :label="`Download ${name}`" :href="actions.downloadUrl(resource)" data-testid="row-download" />
        <PortfolioIconButton v-if="showDiff" icon="diff" :label="`Compare ${name} v${number} with the latest version`" data-testid="row-diff" @click="onDiff" />
        <PortfolioIconButton v-if="showAdd" icon="paperclip" :label="`Add ${name} to chat`" data-testid="row-add" @click="$emit('add', resource)" />
        <PortfolioDeleteButton v-if="!readOnly" :name="name" @delete="onDelete" />
      </span>
    </div>
    <p v-if="error" class="pf-rrow-err" role="alert">{{ error }}</p>
    <PortfolioResourceVersions
      v-if="showVersions && versions.length" :id="`pf-vers-${resource.resource_id}`"
      :group="group" :versions="versions" :session-id="sessionId" :archive="archive" :read-only="readOnly" :show-add="showAdd" @add="(r) => $emit('add', r)"
    />
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import PortfolioIconButton from './PortfolioIconButton.vue'
import PortfolioDeleteButton from './PortfolioDeleteButton.vue'
import PortfolioResourceVersions from './PortfolioResourceVersions.vue'
import { usePortfolioResourceActions } from '@/composables/usePortfolioResourceActions'
import { formatStamp, versionNumberIn } from '@/utils/portfolioTray'

// Issue #2593: THE resource row (tray, per-turn block, and with `compact` the rows of a version list). `group` is the
// tray's grouped entry of the file (versions newest first) when known; without it the row still works but cannot
// expand versions or diff. A name click or the eye opens the viewer; every icon names the file.
const props = defineProps({
  resource: { type: Object, required: true },
  group: { type: Object, default: null },
  sessionId: { type: String, required: true },
  archive: { type: Object, default: null },
  thisTurn: { type: Boolean, default: false },
  compact: { type: Boolean, default: false },
  readOnly: { type: Boolean, default: false },
  showAdd: { type: Boolean, default: false },
})
defineEmits(['add'])
const actions = usePortfolioResourceActions(() => props.sessionId, () => props.archive)
const showVersions = ref(false)
const error = ref('')

const name = computed(() => props.resource.title || props.resource.original_name || 'resource')
const fileLine = computed(() => (props.resource.title && props.resource.original_name && props.resource.title !== props.resource.original_name ? props.resource.original_name : ''))
const versionCount = computed(() => props.group?.version_count ?? props.resource.version_count ?? 1)
const number = computed(() => versionNumberIn(props.group, props.resource))
const versions = computed(() => props.group?.versions || [])
const expandable = computed(() => !props.compact && versions.value.length > 1)
const stamp = computed(() => formatStamp(props.resource.timestamp))
const latestId = computed(() => props.group?.resource_id)
// older versions of a text file can be compared with the latest one
const showDiff = computed(() => !!props.group && props.resource.resource_id !== latestId.value && !!actions.diffPairFor(props.group, props.resource))

async function onDiff(e) {
  error.value = ''
  if ((await actions.diff(props.group, props.resource, e)) === false) error.value = 'Could not load both versions to compare.'
}
async function onDelete() {
  error.value = ''
  try { await actions.remove(props.resource) } catch { error.value = `Could not delete ${name.value}.` }
}
</script>

<style scoped>
.pf-rrow { min-width: 0; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-card); padding: 7px 10px; display: flex; flex-direction: column; gap: 4px; }
.pf-rrow-compact { border: 0; border-top: 1px solid var(--pf-line); border-radius: 0; padding: 6px 0 0; background: transparent; }
.pf-rrow-main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; min-width: 0; }
.pf-rrow-name { min-width: 0; max-width: 100%; padding: 0; border: 0; background: none; color: var(--pf-accent); font-weight: 700; font-size: 13.5px; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.pf-rrow-name:hover { text-decoration: underline; }
.pf-rrow-name:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-rrow-tag { padding: 0 7px; border: 1px solid var(--pf-accent); border-radius: 9px; font-size: 11.5px; white-space: nowrap; }
.pf-rrow-file { color: var(--pf-muted); font-size: 12px; font-family: ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; min-width: 0; }
.pf-rrow-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; min-width: 0; }
.pf-rrow-meta { display: inline-flex; align-items: center; gap: 8px; min-width: 0; color: var(--pf-muted); font-size: 12px; }
.pf-rrow-badge { padding: 0 7px; border: 1px solid var(--pf-line); border-radius: 9px; background: var(--pf-panel); color: var(--pf-text); font-size: 11.5px; cursor: pointer; }
.pf-rrow-badge-static { cursor: default; }
.pf-rrow-badge:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.pf-rrow-btns { display: inline-flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
.pf-rrow-err { margin: 0; color: var(--pf-st-error); font-size: 12px; }
@media (max-width: 599.98px) {
  .pf-rrow-btns { margin-left: 0; width: 100%; }
}
</style>
