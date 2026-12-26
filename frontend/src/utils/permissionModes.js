// The six permission modes with their names and icons: ONE list for the session status bar, the Portfolio menus and the turn panel header.
// 'manual' is the canonical new-write value of the legacy 'default'.
export const PERMISSION_MODES = Object.freeze([
  { value: 'default', label: 'Manual', icon: '🔒' },
  { value: 'acceptEdits', label: 'Accept Edits', icon: '✏️' },
  { value: 'plan', label: 'Plan', icon: '📋' },
  { value: 'dontAsk', label: "Don't Ask", icon: '🚫' },
  { value: 'auto', label: 'Auto', icon: '🤖' },
  { value: 'bypassPermissions', label: 'Bypass', icon: '☢️' },
])
export const normalizeMode = (mode) => (!mode || mode === 'manual' ? 'default' : mode)
export const permissionModeIcon = (mode) => PERMISSION_MODES.find((m) => m.value === normalizeMode(mode))?.icon ?? '🔒'
