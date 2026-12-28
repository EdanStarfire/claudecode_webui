<template>
  <section
    v-show="visible"
    class="pf-selbar"
    role="region"
    aria-label="Selection"
    data-testid="portfolio-selection-bar"
  >
    <div class="pf-selbar-main">
      <span class="pf-selbar-count" role="status" aria-live="polite" data-testid="portfolio-selection-count">{{ countText }}</span>
      <span v-if="selection.hiddenCount > 0" class="pf-selbar-hidden" data-testid="portfolio-selection-hidden">
        +{{ selection.hiddenCount }} hidden by filter
        <button type="button" class="pf-selbar-link" data-testid="portfolio-selection-clear-hidden" @click="selection.clearHidden()">Clear hidden</button>
      </span>
      <span v-if="empty" class="pf-selbar-hint" data-testid="portfolio-selection-hint">Click rows or their checkboxes. Shift-click selects a range.</span>
    </div>
    <div class="pf-selbar-actions">
      <button
        type="button"
        class="pf-selbar-btn"
        :disabled="allSelected"
        :title="allSelected ? 'Everything shown is already selected' : null"
        data-testid="portfolio-selection-all"
        @click="selection.selectAllShown()"
      >Select all shown</button>
      <button
        v-for="b in batchButtons"
        :key="b.key"
        type="button"
        class="pf-selbar-btn"
        :class="{ 'pf-selbar-danger': b.danger }"
        :disabled="b.n === 0 || busy"
        :title="b.n === 0 ? b.none : null"
        :data-testid="`portfolio-selection-${b.key}`"
        @click="b.run($event)"
      >{{ b.label }} {{ b.n }}</button>
      <button
        v-if="selection.info.unread.length > 0"
        type="button"
        class="pf-selbar-btn"
        :disabled="busy"
        data-testid="portfolio-selection-mark-read"
        @click="actions.markReadSelected()"
      >Mark read {{ selection.info.unread.length }}</button>
      <button
        v-if="selection.info.read.length > 0"
        type="button"
        class="pf-selbar-btn"
        :disabled="busy"
        data-testid="portfolio-selection-mark-unread"
        @click="actions.markUnreadSelected()"
      >Mark unread {{ selection.info.read.length }}</button>
      <button
        v-if="selection.shownCount > 0"
        ref="moveBtn"
        type="button"
        class="pf-selbar-btn"
        aria-haspopup="menu"
        :aria-expanded="moveOpen ? 'true' : 'false'"
        :aria-describedby="move.enabled ? null : 'pf-selbar-move-reason'"
        :disabled="!move.enabled || busy"
        data-pf-no-open
        data-testid="portfolio-selection-move"
        @click="openMove"
      >Move to project group</button>
      <button
        v-if="selection.shownCount > 0"
        ref="moveGlobalBtn"
        type="button"
        class="pf-selbar-btn"
        aria-haspopup="menu"
        :aria-expanded="moveGlobalOpen ? 'true' : 'false'"
        :disabled="busy"
        data-pf-no-open
        data-testid="portfolio-selection-move-global"
        @click="openMoveGlobal"
      >Move to global group</button>
      <button type="button" class="pf-selbar-btn pf-selbar-done" data-testid="portfolio-selection-done" @click="selection.done()">Done</button>
    </div>
    <p v-if="selection.shownCount > 0 && !move.enabled" id="pf-selbar-move-reason" class="pf-selbar-reason" data-testid="portfolio-selection-move-reason">Move to project group is off: {{ move.reason.toLowerCase() }}.</p>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { usePortfolioSelection } from '@/composables/usePortfolioSelection'

// Issue #2458 (Portfolio P9): the selection bar in the grid's `selection` area. It shares that single slot
// with the confirmation bar: while a confirmation is open the bar is hidden (v-show, so the confirmation's
// returnFocus still lands on the button that opened it) and the selection is left untouched. PR-A renders
// the non-destructive entries only; the fleet batch buttons are added with their operations.
const actions = usePortfolioActionsInject()
const selection = usePortfolioSelection()
const moveBtn = ref(null)
const moveGlobalBtn = ref(null)
const busy = computed(() => !!actions.batchBusy?.value)

const visible = computed(() => selection.active && (actions.confirm?.state.value ?? 'closed') === 'closed')
const empty = computed(() => selection.count === 0)
const countText = computed(() => (empty.value ? 'Select sessions' : `${selection.shownCount} selected`))
const allSelected = computed(() => selection.model.shownIds.length === 0 || selection.model.shownIds.every((id) => selection.ids.has(id)))
const move = computed(() => actions.moveState?.() ?? { enabled: false, reason: '' })
// Start / Stop / Reset N: counts are live (selected AND shown, applicable only); disabled at 0 with the reason.
const batchButtons = computed(() => {
  const b = actions.batch
  if (!b || selection.shownCount === 0) return []
  const c = b.counts()
  return [
    { key: 'start', label: 'Start', n: c.start, none: 'No selected session can be started', run: (e) => b.askStart({ returnFocus: e.currentTarget }) },
    { key: 'stop', label: 'Stop', n: c.stop, none: 'No selected session can be stopped', danger: true, run: (e) => b.askStop({ returnFocus: e.currentTarget }) },
    { key: 'reset', label: 'Reset', n: c.reset, none: 'No selected session can be reset', danger: true, run: (e) => b.askReset({ returnFocus: e.currentTarget }) },
  ]
})
const MOVE_MENU_ID = 'selection-move'
const moveOpen = computed(() => actions.menus?.current.value?.id === MOVE_MENU_ID)

const MOVE_GLOBAL_MENU_ID = 'selection-move-global'
const moveGlobalOpen = computed(() => actions.menus?.current.value?.id === MOVE_GLOBAL_MENU_ID)
// Issue #2552: any selection (mixed projects, project-less included), ONE request.
function openMoveGlobal(e) {
  if (!moveGlobalBtn.value) return
  actions.menus.open({
    id: MOVE_GLOBAL_MENU_ID,
    anchorEl: moveGlobalBtn.value,
    label: 'Move selected sessions to global group',
    getItems: () => actions.moveGlobalItems(),
    onSelect: (key, ctx) => actions.moveGlobalSelected(key, ctx),
  })
}

function openMove() {
  if (!moveBtn.value || !move.value.enabled) return
  actions.menus.open({
    id: MOVE_MENU_ID,
    anchorEl: moveBtn.value,
    label: 'Move selected sessions to project group',
    getItems: () => actions.moveItems(),
    onSelect: (key) => actions.moveSelected(key.slice('move:'.length)),
  })
}
</script>

<style>
.pf-selbar {
  grid-area: selection;
  box-sizing: border-box;
  min-width: 0;
  max-height: 40vh;
  overflow-y: auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 8px 12px;
  background: var(--pf-panel);
  color: var(--pf-text);
  border-top: 1px solid var(--pf-line);
  border-left: 4px solid var(--pf-accent);
  font-size: 13px;
}
.pf-selbar-main { flex: 1 1 200px; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.pf-selbar-count { font-weight: 600; }
.pf-selbar-hidden, .pf-selbar-hint { color: var(--pf-muted); font-size: 12px; }
.pf-selbar-link {
  min-height: 32px;
  padding: 0 4px;
  border: 0;
  background: transparent;
  color: var(--pf-accent-btn);
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}
.pf-selbar-actions { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.pf-selbar-btn {
  min-width: 32px;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--pf-line);
  border-radius: 6px;
  background: var(--pf-card);
  color: var(--pf-text);
  font-size: 13px;
  cursor: pointer;
}
.pf-selbar-danger { border-color: var(--pf-st-error, var(--pf-line)); }
.pf-selbar-btn:disabled { opacity: 0.5; cursor: default; }
.pf-selbar-done { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); font-weight: 600; }
.pf-selbar-btn:focus-visible, .pf-selbar-link:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-selbar-reason { flex: 1 0 100%; margin: 0; font-size: 12px; color: var(--pf-muted); }
@media (max-width: 767.98px) {
  .pf-selbar-actions { flex: 1 0 100%; }
  .pf-selbar-btn { flex: 1 1 auto; }
}
/* Issue #2487 (P14 PR-4): touch targets reach 44 px on a coarse pointer (rows stay 34 / 26 px tall, so row controls widen only) */
@media (pointer: coarse) {
  .pf-selbar-btn, .pf-selbar-link { min-height: 44px; min-width: 44px; }
}
</style>
