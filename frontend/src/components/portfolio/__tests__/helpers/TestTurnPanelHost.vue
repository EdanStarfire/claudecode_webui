<template>
  <div v-bind="hostRootAttrs" data-testid="test-host">
    <button ref="openBtn" type="button" data-testid="host-open-a" @click="openPanel('a', { opener: $event.currentTarget, fallback: '[data-testid=host-fallback]' })">Open a</button>
    <button type="button" data-testid="host-open-a-t2" @click="openPanel('a', { opener: $event.currentTarget, turn: 2 })">Open a turn 2</button>
    <button v-if="showRemovable" type="button" data-testid="host-removable" @click="openPanel('a', { opener: $event.currentTarget, fallback: '[data-testid=host-fallback]' }); showRemovable = false">Removable</button>
    <button type="button" data-testid="host-fallback">Fallback</button>
    <form v-if="formOpen" data-testid="host-form"><input data-testid="host-form-input"></form>
    <button type="button" data-testid="host-form-open" @click="formOpen = true">Form</button>
    <TurnPanelLayer />
  </div>
</template>

<script setup>
import { onBeforeUnmount, ref } from 'vue'
import { provideTurnPanelHost } from '@/composables/useTurnPanelHost'
import TurnPanelLayer from '../../TurnPanelLayer.vue'

// Issue #2629: the minimal second host of the turn panel (tests only): no timeline, scope, filters or selection.
const props = defineProps({ routeName: { type: String, default: 'host' } })
const { hostRootAttrs, openPanel, esc } = provideTurnPanelHost({ routeName: props.routeName })
const showRemovable = ref(true)
const formOpen = ref(false)
// a host layer: an inline form that closes before the panel
esc.register({ id: 'hostForm', priority: 200, isOpen: () => formOpen.value, close: () => { formOpen.value = false } })
onBeforeUnmount(() => esc.unregister('hostForm'))
</script>
