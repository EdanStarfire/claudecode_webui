<template>
  <section class="pf-opt-section" aria-labelledby="pf-opt-gg-h" data-testid="portfolio-options-global-groups">
    <h3 id="pf-opt-gg-h" class="pf-opt-h pf-opt-h-row">
      Global groups
      <button v-if="compact" type="button" class="pf-opt-btn pf-opt-mini" data-testid="portfolio-gg-new" @click="actions.newGlobalGroup({ returnFocus: $event.currentTarget })">New global group…</button>
    </h3>
    <p v-if="!store.groups.length" class="pf-opt-matches" data-testid="portfolio-gg-empty">No global groups yet.</p>
    <ul v-else class="pf-gg-list">
      <li v-for="(g, i) in store.groups" :key="g.group_id" class="pf-gg-item" :data-testid="`portfolio-gg-${g.group_id}`">
        <span class="pf-gg-name" :title="g.name">{{ g.name }}</span>
        <span class="pf-gg-count" :title="`${counts.get(g.group_id) || 0} sessions in all projects`">{{ counts.get(g.group_id) || 0 }}</span>
        <button type="button" class="pf-opt-btn" :aria-label="`Rename ${g.name}`" data-testid="portfolio-gg-rename" @click="run('rename-group', g, $event)">Rename</button>
        <button type="button" class="pf-opt-btn" :disabled="i === 0" :aria-label="`Move ${g.name} up`" data-testid="portfolio-gg-up" @click="run('move-up', g, $event)">&#9650;</button>
        <button type="button" class="pf-opt-btn" :disabled="i === store.groups.length - 1" :aria-label="`Move ${g.name} down`" data-testid="portfolio-gg-down" @click="run('move-down', g, $event)">&#9660;</button>
        <button type="button" class="pf-opt-btn pf-gg-del" :aria-label="`Delete ${g.name}`" data-testid="portfolio-gg-delete" @click="run('delete-group', g, $event)">Delete</button>
      </li>
    </ul>
    <button v-if="!compact" type="button" class="pf-opt-btn pf-opt-clear-all" data-testid="portfolio-gg-new" @click="actions.newGlobalGroup({ returnFocus: $event.currentTarget })">New global group…</button>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { useSessionStore } from '@/stores/session'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { usePortfolioCompact } from '@/composables/usePortfolioCompact'

// Issue #2552: the "Global groups" manager of the Options panel: rename, order and delete every definition (also
// the ones with no session in scope) and create a new one. The same controller as the group row menu; the sessions
// counts are program-wide (every project).
// Issue #2612: phones: "New global group…" sits in the section header.
const compact = usePortfolioCompact()
const store = useGlobalGroupsStore()
const sessionStore = useSessionStore()
const actions = usePortfolioActionsInject()
const counts = computed(() => {
  const m = new Map()
  for (const s of sessionStore.sessions.values()) if (!s.is_ephemeral && s.global_group_id) m.set(s.global_group_id, (m.get(s.global_group_id) || 0) + 1)
  return m
})
const run = (key, g, e) => actions.runGlobalGroup?.(key, g.group_id, { returnFocus: e.currentTarget })
</script>

<style>
.pf-options-panel .pf-gg-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.pf-options-panel .pf-gg-item { display: flex; align-items: center; gap: 4px; }
.pf-options-panel .pf-gg-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.pf-options-panel .pf-gg-count { flex: none; min-width: 2ch; text-align: center; font-size: 11px; color: var(--pf-muted); border: 1px solid var(--pf-line); border-radius: 9px; padding: 0 6px; }
.pf-options-panel .pf-gg-item .pf-opt-btn { flex: none; padding: 0 8px; }
@media (max-width: 767.98px) {
  .pf-options-panel .pf-gg-item { flex-wrap: wrap; }
  .pf-options-panel .pf-gg-name { flex: 1 0 calc(100% - 6ch); }
}
</style>
