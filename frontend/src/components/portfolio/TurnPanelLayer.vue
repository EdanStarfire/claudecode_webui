<template>
  <PortfolioToasts />
  <PortfolioMenu />
  <PortfolioConfirmBar />
  <PortfolioTurnPanel v-if="actions.turnPanel.state.open" />
</template>

<script setup>
import { defineAsyncComponent } from 'vue'
import PortfolioToasts from './PortfolioToasts.vue'
import PortfolioMenu from './PortfolioMenu.vue'
import PortfolioConfirmBar from './PortfolioConfirmBar.vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'

// Issue #2629: what a non-Portfolio host renders for the turn panel (see composables/useTurnPanelHost.js). The panel stays a lazy chunk.
const PortfolioTurnPanel = defineAsyncComponent(() => import('./PortfolioTurnPanel.vue'))
const actions = usePortfolioActionsInject()
</script>
