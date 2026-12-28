<template>
  <AagSection
    kind="blocking"
    title="Blocking"
    description="Sessions stuck on you: waiting for an answer, or in error."
    empty-text="Nothing is blocked."
    :count="store.blocking.length"
    :status="status"
    @retry="retry"
  >
    <AagAttentionNotice text="Prompt details and error times are unavailable." />
    <template v-for="card in store.blockingCards" :key="card.key">
      <AagRow
        v-if="card.type === 'prompt'"
        :entry="card.entry"
        :open-label="`Open ${card.entry.name} at the turn waiting for your answer: `"
        :data-aag-card="card.key"
        @open="(el) => actions.open(card.entry, el, 'blocking', 'waiting')"
      >
        <template #meta>
          <span v-if="card.detailed" class="aag-chip" data-testid="aag-kind">{{ card.label }}</span>
          <span v-else class="aag-state">Waiting for your answer</span>
          <span v-if="card.atMs !== null" class="aag-wait" data-testid="aag-wait">{{ card.detailed ? `Waiting ${ago(card.atMs)}` : `· ${ago(card.atMs)}` }}</span>
        </template>
        <template #detail>
          <span v-if="card.summary" class="aag-summary" :title="card.summary" data-testid="aag-summary">{{ shorten(card.summary) }}</span>
        </template>
      </AagRow>
      <AagRow v-else :entry="card.entry" :data-aag-card="card.key">
        <template #meta>
          <span class="aag-state">Error</span>
          <span v-if="card.atMs !== null" class="aag-wait" data-testid="aag-wait">{{ ago(card.atMs) }} ago</span>
        </template>
        <template #detail>
          <p v-if="card.text" class="aag-row-error" :title="card.text" data-testid="aag-error-text">{{ shorten(card.text) }}</p>
          <p v-if="resumeText(card)" class="aag-row-error" data-testid="aag-resume">{{ resumeText(card) }}</p>
          <p v-if="actions.restartErrors.value.get(card.entry.id)" class="aag-row-error" role="status" data-testid="aag-restart-error">
            Restart failed: {{ shorten(actions.restartErrors.value.get(card.entry.id)) }}
          </p>
        </template>
        <template #actions>
          <button
            type="button"
            class="aag-btn"
            :disabled="actions.busyIds.value.has(card.entry.id)"
            :aria-label="`Restart ${card.entry.name}`"
            data-testid="aag-restart"
            @click="actions.restart(card.entry.id)"
          >{{ actions.busyIds.value.has(card.entry.id) ? 'Restarting…' : 'Restart' }}</button>
          <button type="button" class="aag-btn aag-btn-primary" data-aag-open :aria-label="`Open ${card.entry.name}`" data-testid="aag-open" @click="actions.open(card.entry, $event.currentTarget, 'blocking')">Open</button>
        </template>
      </AagRow>
    </template>
  </AagSection>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, watch } from 'vue'
import AagSection from './AagSection.vue'
import AagRow from './AagRow.vue'
import AagAttentionNotice from './AagAttentionNotice.vue'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { useAtAGlanceActions } from '@/composables/useAtAGlance'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { formatDuration } from '@/utils/portfolioLabels'
import { shorten } from '@/utils/atAGlance'

// Issue #2633 (AG4): one card per open prompt (oldest first), then errored sessions (oldest error first). A prompt card is one
// button that opens the panel at the waiting turn; there are no answer buttons. A session with several prompts has a card each,
// and counts once. Cards leave as the attention events and the session state say so, wherever the prompt was answered.
const store = useAtAGlanceStore()
const uiStore = useUIStore()
const actions = useAtAGlanceActions()
const { now } = usePortfolioNow()
const status = computed(() => uiStore.appDataStatus)
const retry = () => usePollingStore().loadAppData()
const ago = (atMs) => formatDuration(Math.max(0, now.value - atMs))
const resumeText = (card) => {
  if (card.resumeAtMs === null || card.resumeAtMs <= now.value) return ''
  const at = new Date(card.resumeAtMs)
  const sameDay = at.toDateString() === new Date(now.value).toDateString()
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return `Resumes ${sameDay ? 'at' : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })} at`} ${time}`
}

// Focus on a card that disappears moves to the card now in its place, else the section heading.
let lastFocus = null // { key, index }
const section = () => document.querySelector('[data-testid="aag-section-blocking"]')
function onFocusIn(event) {
  const row = event.target.closest?.('[data-aag-card]')
  const cards = store.blockingCards
  const key = row?.getAttribute('data-aag-card')
  lastFocus = key ? { key, index: cards.findIndex((c) => c.key === key) } : null
}
onMounted(() => section()?.addEventListener('focusin', onFocusIn))
onBeforeUnmount(() => section()?.removeEventListener('focusin', onFocusIn))
watch(() => store.blockingCards.map((c) => c.key).join('|'), async () => {
  const gone = lastFocus
  if (!gone || store.blockingCards.some((c) => c.key === gone.key)) return
  await nextTick()
  const active = document.activeElement
  if (active && active !== document.body && section()?.contains(active)) return
  const rows = section()?.querySelectorAll('[data-aag-card]') || []
  const target = rows[Math.min(Math.max(gone.index, 0), rows.length - 1)]?.querySelector('button')
  ;(target || section()?.querySelector('[data-aag-heading]'))?.focus()
  lastFocus = null
})
</script>

<style>
.aag-chip { display: inline-block; max-width: 100%; margin-right: 8px; padding: 0 8px; border: 1px solid var(--pf-line); border-radius: 10px; background: var(--pf-accent-soft); color: var(--pf-text); font-size: 12px; line-height: 20px; overflow-wrap: anywhere; }
.aag-state { margin-right: 8px; }
.aag-wait { color: var(--pf-muted); }
.aag-summary { display: -webkit-box; margin-top: 4px; font-size: 13px; color: var(--pf-text); overflow: hidden; overflow-wrap: anywhere; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
</style>
