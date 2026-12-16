// Mirrors backend config_resolution.resolve_effective_config's profile step: the config of
// EVERY profile bound to a template (all areas, profile_ids insertion order) merged shallowly.
// Profiles hold only their own area's keys, so later profiles never collide with earlier ones.
// Missing/unloaded profiles are skipped.
export function mergeBoundProfiles(profileIds, getProfile) {
  const merged = {}
  for (const id of Object.values(profileIds || {})) {
    if (!id) continue
    Object.assign(merged, getProfile(id)?.config || {})
  }
  return merged
}
