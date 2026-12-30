// Issue #2634: "nothing selected" (a session was deleted or ended, vanished elsewhere, a new session was cancelled) leads to the
// start page of the view the owner was in. Nobody is moved off At a Glance by such an action.
export function startPagePath(viewMode) {
  return viewMode === 'portfolio' ? '/portfolio' : '/overview'
}

export function goToStartPage(router, viewMode) {
  if (['at-a-glance', 'followups'].includes(router.currentRoute.value.name)) return
  router.push(startPagePath(viewMode))
}
