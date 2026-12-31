// Issue #2634: "nothing selected" (a session was deleted or ended, vanished elsewhere, a new session was cancelled) leads to the
// start page, At a Glance. Nobody is moved off At a Glance or Follow-ups by such an action.
export function goToStartPage(router) {
  if (['at-a-glance', 'followups'].includes(router.currentRoute.value.name)) return
  router.push('/')
}
