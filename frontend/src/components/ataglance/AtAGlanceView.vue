<template>
  <div class="aag-view" v-bind="hostRootAttrs" :style="{ '--pf-bottom-h': actions.undo.value ? '72px' : '24px' }" data-testid="at-a-glance-view">
    <div class="aag-scroll">
      <div class="aag-page">
        <h1 class="aag-title">At a Glance</h1>
        <!-- Slots of the later stages (hidden until built): each is its own component; a stage replaces only its own file. -->
        <AagStatusLine />
        <AagDigestStrip />
        <section v-if="firstUse" class="aag-section aag-first-use" aria-labelledby="aag-first-use-title" data-testid="aag-first-use">
          <h2 id="aag-first-use-title" class="aag-section-title">Welcome</h2>
          <p class="aag-section-desc">
            This page shows what needs you: sessions waiting on an answer, errors, finished work to review and follow-ups.
            Nothing is here yet because there are no projects or sessions. Create a project, then add a session to it.
          </p>
          <button type="button" class="aag-btn" data-testid="aag-first-use-create" @click="uiStore.showModal('create-project')">Create project</button>
        </section>
        <!-- DOM order = visible order. One column: B, N, U, W, S, C; two columns: left (B, N), C under it, right (U, W, S). -->
        <div class="aag-grid" :class="{ 'aag-grid-wide': wide }">
          <template v-for="part in parts" :key="part">
            <div v-if="part === 'left'" class="aag-col aag-col-left" data-testid="aag-col-left">
              <AagBlockingSection />
              <AagNextActionsSection />
            </div>
            <div v-else-if="part === 'right'" class="aag-col aag-col-right" data-testid="aag-col-right">
              <AagUnreadSection />
              <AagWaitingSection />
              <AagScheduleHealthSection />
            </div>
            <div v-else class="aag-col aag-col-done" data-testid="aag-col-done">
              <AagCompletedSection />
            </div>
          </template>
        </div>
      </div>
    </div>
    <AagUndoBar />
    <TurnPanelLayer />
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { useUIStore } from '@/stores/ui'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { provideTurnPanelHost } from '@/composables/useTurnPanelHost'
import { provideAtAGlanceActions } from '@/composables/useAtAGlance'
import TurnPanelLayer from '../portfolio/TurnPanelLayer.vue'
import AagBlockingSection from './AagBlockingSection.vue'
import AagUnreadSection from './AagUnreadSection.vue'
import AagNextActionsSection from './AagNextActionsSection.vue'
import AagCompletedSection from './AagCompletedSection.vue'
import AagWaitingSection from './AagWaitingSection.vue'
import AagScheduleHealthSection from './AagScheduleHealthSection.vue'
import AagStatusLine from './AagStatusLine.vue'
import AagDigestStrip from './AagDigestStrip.vue'
import AagUndoBar from './AagUndoBar.vue'
import { useAttentionLoader } from '@/composables/useAttentionLoader'

// Issue #2632 (At a Glance AG2): the triage page. Hosts the turn panel (AG1 seam) and provides the shared actions to its
// sections. It loads nothing itself: lists come from the session / project stores the app already keeps live.
const uiStore = useUIStore()
const projectStore = useProjectStore()
const sessionStore = useSessionStore()
// Issue #2634: first use (nothing loaded wrongly counts as empty: only after a successful load) explains the page and offers a project.
const firstUse = computed(() => uiStore.appDataStatus === 'loaded' && projectStore.projects.size === 0 && sessionStore.sessions.size === 0)
// Issue #2698: the two-column breakpoint decides only the ORDER of the three keyed blocks (Vue moves them, never remounts), so typed text,
// open forms and the Completed section's state survive a resize and keyboard / screen-reader order always equals the visible order.
const wideQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(min-width: 861px)') : null
const wide = ref(!!wideQuery?.matches)
const onWide = (e) => { wide.value = e.matches }
wideQuery?.addEventListener?.('change', onWide)
onBeforeUnmount(() => wideQuery?.removeEventListener?.('change', onWide))
const parts = computed(() => (wide.value ? ['left', 'done', 'right'] : ['left', 'right', 'done']))
const host = provideTurnPanelHost({ routeName: 'at-a-glance' })
const { hostRootAttrs } = host
const actions = provideAtAGlanceActions(host)
useAttentionLoader()
</script>

<style>
.aag-view {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--pf-bg);
  color: var(--pf-text);
}
.aag-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.aag-page { max-width: 1400px; margin: 0 auto; padding: 12px 16px 96px; min-width: 0; }
.aag-title { font-size: 18px; font-weight: 600; margin: 0 0 12px; color: var(--pf-text); }
.aag-first-use { margin-bottom: 16px; }
.aag-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.aag-col { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.aag-grid:not(.aag-grid-wide) .aag-col { display: contents; }
.aag-grid-wide { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: auto 1fr; }
.aag-grid-wide .aag-col-left { grid-column: 1; grid-row: 1; }
.aag-grid-wide .aag-col-done { grid-column: 1; grid-row: 2; }
.aag-grid-wide .aag-col-right { grid-column: 2; grid-row: 1 / span 2; }
@media (max-width: 480px) {
  .aag-page { padding: 8px 8px 96px; }
}

.aag-section { background: var(--pf-card); border: 1px solid var(--pf-line); border-radius: 8px; padding: 12px; min-width: 0; }
.aag-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.aag-section-title { font-size: 15px; font-weight: 600; margin: 0; color: var(--pf-text); }
.aag-section-title:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.aag-count {
  display: inline-block;
  min-width: 20px;
  padding: 0 6px;
  margin-left: 4px;
  border-radius: 10px;
  background: var(--pf-accent-soft);
  color: var(--pf-text);
  font-size: 12px;
  line-height: 20px;
  text-align: center;
}
.aag-section-actions { display: contents; }
.aag-section-title-fold { flex: 1 1 auto; min-width: 0; }
.aag-fold-btn {
  display: flex; align-items: center; gap: 4px; width: 100%; min-height: 44px; padding: 0 4px; border: 0; border-radius: 4px;
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.aag-fold-btn:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 1px; }
.aag-fold-note { margin-left: 4px; font-size: 12px; font-weight: 400; color: var(--pf-muted); }
.aag-fold-chevron { margin-left: auto; width: 8px; height: 8px; border-right: 2px solid var(--pf-muted); border-bottom: 2px solid var(--pf-muted); transform: rotate(45deg); transition: transform 0.15s; }
.aag-fold-chevron.aag-fold-open { transform: rotate(-135deg); }
@media (prefers-reduced-motion: reduce) { .aag-fold-chevron { transition: none; } }
.aag-section-desc { margin: 4px 0 8px; font-size: 12px; color: var(--pf-muted); }
.aag-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.aag-empty { margin: 8px 0 0; font-size: 13px; color: var(--pf-muted); display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

.aag-row { display: flex; align-items: flex-start; gap: 10px; padding: 8px 4px; border-top: 1px solid var(--pf-line); min-width: 0; }
.aag-row:first-child { border-top: 0; }
.aag-row > .pf-dot-wrap { margin-top: 3px; }
.aag-row-main { flex: 1 1 auto; min-width: 0; }
.aag-row-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.aag-row-name { font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.aag-row-project { flex: none; max-width: 40%; font-size: 12px; color: var(--pf-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aag-row-meta { font-size: 12px; color: var(--pf-muted); }
.aag-row-error { margin: 4px 0 0; font-size: 12px; color: var(--pf-text); overflow-wrap: anywhere; }
.aag-row-actions { flex: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.aag-arrived { background: var(--pf-accent-soft); }
@media (prefers-reduced-motion: no-preference) {
  .aag-arrived { animation: aag-arrive 3s ease-out; }
  @keyframes aag-arrive { from { background: var(--pf-accent); } to { background: var(--pf-accent-soft); } }
}
@media (max-width: 480px) {
  .aag-row { flex-wrap: wrap; }
  .aag-row-main { flex-basis: calc(100% - 30px); }
  .aag-row-actions { flex-basis: 100%; justify-content: flex-start; }
}

.aag-btn {
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  background: transparent;
  color: var(--pf-text);
  font-size: 12px;
  cursor: pointer;
}
.aag-btn:disabled { opacity: 0.6; cursor: default; }
.aag-btn-primary { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); }
.aag-btn:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: 1px; }
@media (pointer: coarse) {
  .aag-btn { min-height: 44px; min-width: 44px; padding: 0 14px; }
  /* icon buttons sit in the same action row as the 44 px text buttons: same visual size, not only the hit area */
  .aag-row .aag-row-actions .pf-icb { min-width: 44px; height: 44px; }
}

.aag-undo-wrap { position: absolute; left: 50%; bottom: 8px; transform: translateX(-50%); z-index: 1045; width: min(560px, calc(100% - 16px)); pointer-events: none; }
.aag-undo {
  pointer-events: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  background: var(--pf-card);
  color: var(--pf-text);
  border: 1px solid var(--pf-line);
  border-left: 4px solid var(--pf-st-processing);
  border-radius: 6px;
  box-shadow: 0 4px 12px var(--pf-grid-strong);
  font-size: 13px;
}
.aag-undo-text { flex: 1 1 160px; min-width: 0; overflow-wrap: anywhere; }
</style>
