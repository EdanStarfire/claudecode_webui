import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { api } from '../utils/api'
import { sortProviders, sortModels, combinedModelOptions } from '../utils/providerOrder'

export const useProviderCatalogStore = defineStore('providerCatalog', () => {
  const entries  = ref([])
  const status   = ref({
    running: false, port: null, pending_changes: false,
    model_count: 0, last_restart: null, last_error: null,
  })
  const loading    = ref(false)
  const loaded     = ref(false)
  const restarting = ref(false)

  // Issue #2403: display-only stars, kept out of pending_changes (separate backend file).
  const favorites  = ref({ providers: [], models: {} })

  const pendingChanges = computed(() => status.value.pending_changes || false)

  function getEntry(id) {
    return entries.value.find(e => e.id === id)
  }

  function modelsForEntry(id) {
    return getEntry(id)?.models || []
  }

  const sortedEntries = computed(() => sortProviders(entries.value, favorites.value))
  const classifierOptions = computed(() => combinedModelOptions(entries.value, favorites.value))

  function sortedModelsForEntry(id) {
    return sortModels(modelsForEntry(id), favorites.value.models?.[id])
  }

  function isFavoriteProvider(id) {
    return favorites.value.providers.includes(id)
  }

  function isFavoriteModel(providerId, modelId) {
    return (favorites.value.models?.[providerId] || []).includes(modelId)
  }

  function normalizeFavorites(raw) {
    return { providers: raw?.providers || [], models: raw?.models || {} }
  }

  // Toggles are serialised: each builds its document from the latest optimistic state and the
  // PUT of the previous one finishes first, so the last click wins.
  let toggleChain = null

  function applyToggle(mutate) {
    const run = async () => {
      const previous = favorites.value
      const next = {
        providers: [...previous.providers],
        models: Object.fromEntries(Object.entries(previous.models).map(([k, v]) => [k, [...v]])),
      }
      mutate(next)
      favorites.value = next
      try {
        favorites.value = normalizeFavorites(await api.put('/api/provider-catalog/favorites', next))
      } catch (e) {
        favorites.value = previous
        throw e
      }
    }
    // Idle: run now so the optimistic update is synchronous; otherwise queue behind the last one.
    const result = toggleChain ? toggleChain.then(run, run) : run()
    const tail = result.catch(() => {}).then(() => { if (toggleChain === tail) toggleChain = null })
    toggleChain = tail
    return result
  }

  function toggleIn(list, id) {
    const i = list.indexOf(id)
    if (i >= 0) list.splice(i, 1)
    else list.push(id)
  }

  function toggleFavoriteProvider(id) {
    return applyToggle(doc => toggleIn(doc.providers, id))
  }

  function toggleFavoriteModel(providerId, modelId) {
    return applyToggle(doc => {
      const list = doc.models[providerId] || []
      toggleIn(list, modelId)
      if (list.length) doc.models[providerId] = list
      else delete doc.models[providerId]
    })
  }

  async function fetchEntries() {
    loading.value = true
    try {
      const result = await api.get('/api/provider-catalog')
      entries.value = result.entries || []
      status.value = { ...status.value, pending_changes: result.pending_changes || false }
      // A toggle in flight owns the favorites state; a stale GET must not overwrite it.
      if (!toggleChain) favorites.value = normalizeFavorites(result.favorites)
      loaded.value = true
    } catch (e) {
      console.error('Failed to fetch provider catalog:', e)
    } finally {
      loading.value = false
    }
  }

  async function fetchIfEmpty() {
    if (loaded.value) return
    await fetchEntries()
  }

  async function fetchStatus() {
    try {
      const result = await api.get('/api/provider-catalog/status')
      status.value = result
    } catch (e) {
      console.error('Failed to fetch provider catalog status:', e)
    }
  }

  async function createEntry(data) {
    const result = await api.post('/api/provider-catalog', data)
    await fetchEntries()
    return result
  }

  async function updateEntry(id, data) {
    const result = await api.put(`/api/provider-catalog/${encodeURIComponent(id)}`, data)
    await fetchEntries()
    return result
  }

  async function deleteEntry(id) {
    await api.delete(`/api/provider-catalog/${encodeURIComponent(id)}`)
    await fetchEntries()
  }

  async function restartProxy() {
    restarting.value = true
    try {
      const result = await api.post('/api/provider-catalog/restart', {})
      status.value = result
    } finally {
      restarting.value = false
    }
  }

  return {
    entries, favorites, pendingChanges, status, loading, loaded, restarting,
    getEntry, modelsForEntry,
    sortedEntries, classifierOptions, sortedModelsForEntry, isFavoriteProvider, isFavoriteModel,
    toggleFavoriteProvider, toggleFavoriteModel,
    fetchEntries, fetchIfEmpty, fetchStatus,
    createEntry, updateEntry, deleteEntry, restartProxy,
  }
})
