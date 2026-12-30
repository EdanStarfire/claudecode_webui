<template>
  <span class="fh-title-line">
    <button v-if="actions?.canOpen(row)" type="button" class="fh-link" data-testid="fh-open" :aria-label="`${row.what}. Open in session ${sessionLabel(row)}`" @click="actions.openFollowup(row, period, $event.currentTarget)">{{ row.what }}</button>
    <span v-else class="fh-title-plain" data-testid="fh-title-plain">{{ row.what }}</span>
  </span>
</template>

<script setup>
import { inject } from 'vue'
import { sessionLabel } from '@/utils/followupHistory'

// Issue #2675: the title of a follow-up in the Report / All lists: a button that opens its session at the latest turn with an action
// (tray at this follow-up) while the session exists; the item of a deleted session is plain text. Agent text is interpolated only.
defineProps({ row: { type: Object, required: true }, period: { type: Object, default: null } })
const actions = inject('fhActions', null)
</script>

<style scoped>
.fh-title-line { font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
.fh-title-line .fh-link { font-weight: 600; }
</style>
