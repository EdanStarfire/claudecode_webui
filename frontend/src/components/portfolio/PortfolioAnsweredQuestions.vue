<template>
  <section class="pf-aq" :class="`pf-aq-${view.state}`" :aria-label="view.heading" data-testid="turn-answered" :data-state="view.state">
    <h4 ref="headingEl" tabindex="-1" data-testid="turn-answered-heading">{{ view.heading }}</h4>
    <p v-if="view.reason" class="pf-aq-reason" data-testid="turn-answered-reason"><b>Reason:</b> {{ view.reason }}</p>
    <p v-if="view.state === 'unrecorded'" class="pf-aq-reason" data-testid="turn-answered-unrecorded">
      {{ view.resultText ? 'Answer not recorded as choices. The tool result was:' : 'Answer not recorded.' }}
    </p>
    <pre v-if="view.resultText" class="pf-aq-raw">{{ view.resultText }}</pre>
    <div v-for="(q, qi) in view.questions" :key="qi" class="pf-aq-q" data-testid="turn-answered-question">
      <p class="pf-aq-qt"><span v-if="q.header" class="pf-aq-chip">{{ q.header }}</span> {{ q.question }}</p>
      <ul v-if="chosen(q).length" class="pf-aq-opts" role="list">
        <li v-for="(o, oi) in chosen(q)" :key="oi" class="pf-aq-opt" data-selected="true" data-testid="turn-answered-option">
          <span class="pf-aq-mark" aria-hidden="true">{{ q.multi ? '☑' : '✓' }}</span>
          <span class="pf-aq-body">
            <b>{{ o.label }}</b><span class="pf-aq-sr"> (Selected)</span>
            <span v-if="o.description" class="pf-aq-desc" :title="o.description">{{ o.description }}</span>
          </span>
        </li>
      </ul>
      <div v-if="q.own_words !== null" class="pf-aq-own" data-testid="turn-answered-own">
        <b>Your own words</b>
        <span class="pf-aq-text">{{ shown(`o${qi}`, q.own_words) }}</span>
        <button v-if="long(q.own_words)" type="button" class="pf-aq-more" :aria-expanded="open[`o${qi}`] ? 'true' : 'false'" @click="toggle(`o${qi}`)">{{ open[`o${qi}`] ? 'Show less' : 'Show more' }}</button>
      </div>
      <div v-if="q.note !== null" class="pf-aq-own" data-testid="turn-answered-note">
        <b>Note</b>
        <span class="pf-aq-text">{{ shown(`n${qi}`, q.note) }}</span>
        <button v-if="long(q.note)" type="button" class="pf-aq-more" :aria-expanded="open[`n${qi}`] ? 'true' : 'false'" @click="toggle(`n${qi}`)">{{ open[`n${qi}`] ? 'Show less' : 'Show more' }}</button>
      </div>
      <p v-if="q.state === 'skipped' && view.state === 'answered'" class="pf-aq-skip" data-testid="turn-answered-skipped">Not answered</p>
    </div>
  </section>
</template>

<script setup>
import { reactive, ref } from 'vue'

// Issue #2568: the one renderer of an answered AskUserQuestion (optimistic right after the submit and persisted after a reload).
// Props: the view of utils/portfolioAnswered.js::buildAnsweredView. Plain text interpolation only (no markdown, no raw HTML).
defineProps({ view: { type: Object, required: true } })
const LONG = 600
const open = reactive({})
const long = (t) => typeof t === 'string' && t.length > LONG
const shown = (key, t) => (long(t) && !open[key] ? `${t.slice(0, LONG)}…` : t)
const toggle = (key) => { open[key] = !open[key] }
// only the selected options are rendered (owner decision): the unselected choices are noise once answered
const chosen = (q) => q.options.filter((o) => o.selected)
const headingEl = ref(null)
defineExpose({ focusHeading: (opts) => headingEl.value?.focus(opts?.scroll === false ? { preventScroll: true } : undefined) })
</script>

<style scoped>
.pf-aq { border: 1px solid var(--pf-line); border-radius: 8px; padding: 10px 12px; background: var(--pf-panel); min-width: 0; }
h4 { margin: 0 0 6px; font-size: 13px; color: var(--pf-text); }
h4:focus { outline: 0; }
h4:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }
.pf-aq-reason { margin: 4px 0; color: var(--pf-muted); overflow-wrap: anywhere; }
.pf-aq-raw { margin: 4px 0; max-height: 160px; overflow: auto; padding: 6px 8px; border: 1px solid var(--pf-line); border-radius: 6px; background: var(--pf-bg); font-size: 12.5px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--pf-text); }
.pf-aq-q { margin-top: 8px; min-width: 0; }
.pf-aq-q + .pf-aq-q { padding-top: 8px; border-top: 1px solid var(--pf-line); }
.pf-aq-qt { margin: 0 0 6px; font-weight: 600; overflow-wrap: anywhere; }
.pf-aq-chip { display: inline-block; margin-right: 4px; padding: 0 7px; border: 1px solid var(--pf-line); border-radius: 9px; font-size: 11.5px; font-weight: 400; color: var(--pf-muted); }
.pf-aq-opts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.pf-aq-opt { display: flex; gap: 6px; min-width: 0; color: var(--pf-text); }
.pf-aq-mark { flex: none; width: 1.2em; text-align: center; color: var(--pf-accent); font-weight: 700; }
.pf-aq-body { min-width: 0; overflow-wrap: anywhere; }
.pf-aq-body b { font-weight: 600; }
.pf-aq-desc { display: block; font-size: 12.5px; color: var(--pf-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pf-aq-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.pf-aq-own { margin-top: 6px; padding: 6px 10px; border-left: 3px solid var(--pf-accent); background: var(--pf-card); overflow-wrap: anywhere; }
.pf-aq-own b { display: block; font-size: 12px; color: var(--pf-muted); }
.pf-aq-text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--pf-text); }
.pf-aq-more { display: block; margin-top: 2px; padding: 0; border: 0; background: none; color: var(--pf-accent); text-decoration: underline; font-size: 12.5px; cursor: pointer; }
.pf-aq-skip { margin: 6px 0 0; color: var(--pf-muted); font-style: italic; }
@media (pointer: coarse) { .pf-aq-more { min-height: 44px; } }
</style>
