// Issue #2403: the one ordering rule for provider-catalog pickers and the Providers tab.
// Pure: consumed only through the providerCatalog store getters.

// Must match MODEL_ALIAS_SEP in backend/litellm_proxy_manager.py
export const MODEL_ALIAS_SEP = '--'

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

// Case-insensitive, numeric-aware; ties fall back to the raw codepoint order of the key.
export function compareLabels(a, b) {
  const c = collator.compare(String(a), String(b))
  if (c !== 0) return c
  const sa = String(a), sb = String(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

// Favorites first, then alphabetical, then original index (deterministic).
function sortItems(items, labelOf, isFav) {
  return items
    .map((item, origIndex) => ({ item, origIndex, favorite: !!isFav(item), label: labelOf(item) }))
    .sort((x, y) =>
      (x.favorite === y.favorite ? 0 : x.favorite ? -1 : 1) ||
      compareLabels(x.label, y.label) ||
      x.origIndex - y.origIndex)
}

export function modelLabel(model) {
  return model.id
}

export function sortProviders(entries, favs) {
  const set = new Set(favs?.providers || [])
  return sortItems(entries || [], e => e.id, e => set.has(e.id)).map(x => x.item)
}

// Returns [{ model, origIndex, favorite }] so callers can keep the original array index.
export function sortModels(models, favModelIds) {
  const set = new Set(favModelIds || [])
  return sortItems(models || [], modelLabel, m => set.has(m.id))
    .map(({ item, origIndex, favorite }) => ({ model: item, origIndex, favorite }))
}

// Flat provider-then-model list for the classifier datalist (favorite providers first, then
// alphabetical; within each, favorite models first).
export function combinedModelOptions(entries, favs) {
  const out = []
  for (const entry of sortProviders(entries, favs)) {
    for (const { model, favorite } of sortModels(entry.models, favs?.models?.[entry.id])) {
      out.push({
        alias: `${entry.id}${MODEL_ALIAS_SEP}${model.id}`,
        label: `${favorite ? '★ ' : ''}${entry.name || entry.id}: ${modelLabel(model)}`,
        favorite,
        title: model.litellm_model || '',
      })
    }
  }
  return out
}
