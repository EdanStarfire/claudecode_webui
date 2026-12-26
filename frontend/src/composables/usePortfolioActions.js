import { inject, provide, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useSessionStore, buildSeedSessionRoute } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useLegionStore } from '@/stores/legion'
import { useQueueStore } from '@/stores/queue'
import { groupMenuItems, permissionModeItems, permissionModeLabel, projectMenuItems, sessionMenuItems } from '@/utils/portfolioMenus'
import { createPortfolioMenu } from './usePortfolioMenu'
import { createPortfolioConfirm } from './usePortfolioConfirm'
import { usePortfolioToastsLifecycle } from './usePortfolioToasts'
import { createPortfolioFleet } from './usePortfolioFleet'
import { moveAvailability, moveTargetItems } from '@/utils/portfolioSelection'
import { createPortfolioBatch, pool } from './usePortfolioBatch'
import { PHONE_QUERY } from '@/utils/portfolioColumns'
import { INERT_TURN_PANEL, createPortfolioTurnPanel } from './usePortfolioTurnPanel'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { usePollingStore } from '@/stores/polling'
import { usePortfolioTrayStore } from '@/stores/portfolioTray'
import { createAttachments } from './useAttachments'

// Portfolio actions (issue #2441, P8): the controllers (menu, toasts, confirm bar, fleet) and thin
// action functions over the existing stores, provided once by PortfolioView so P9 (selection) reuses
// the same menu / confirm / toast slots. Every failure toast is persistent and names the session.
export const PORTFOLIO_ACTIONS = Symbol('portfolio-actions')

const errText = (e) => e?.data?.detail || e?.message || String(e)

export function createPortfolioActions({ getScope = () => 'all', getProjectIds = () => [], toasts, selection = null, esc = null } = {}) {
  const router = useRouter()
  const route = useRoute()
  const projectStore = useProjectStore()
  const tray = usePortfolioTrayStore()
  const sessionStore = useSessionStore()
  const uiStore = useUIStore()
  const legionStore = useLegionStore()
  const queueStore = useQueueStore()
  const pollingStore = usePollingStore()
  const menus = createPortfolioMenu()
  const toast = toasts ?? usePortfolioToastsLifecycle()
  const confirm = createPortfolioConfirm({
    onRefused: () => toast.push({ kind: 'warning', text: 'An operation is already in progress. Wait for it to finish.' }),
  })
  const fleet = createPortfolioFleet({ legionStore, sessionStore, queueStore, projectStore, uiStore, toasts: toast, confirm })
  // Issue #2460 (P11): the turn panel controller (read-only fly-in); P12 reuses it through this object.
  const turnPanel = createPortfolioTurnPanel({
    router, route, sessionStore, turnsStore: usePortfolioTurnsStore(), esc, toasts: toast,
    isLoaded: () => uiStore.appDataStatus === 'loaded',
    sendMessage: (id, text, metadata) => pollingStore.sendMessageTo(id, text, metadata),
    isPhone: () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !!window.matchMedia(PHONE_QUERY).matches,
    // issue 2521: "Send when idle" = the session queue; reset_session is always false (a reply never resets the session)
    enqueueMessage: async (id, text, metadata) => {
      try { await queueStore.enqueueMessage(id, text, false, metadata || null); return { ok: true, status: 200, error: null } } catch (err) {
        return { ok: false, status: err?.status || 0, error: err?.data?.detail || err?.message || 'Failed to queue message' }
      }
    },
    queueStore,
    attachments: createAttachments({ sessionStore }), // issue 2532: the same attachment list as the session message box
    openQueuePanel: () => uiStore.setPanelExpanded('queue', true),
    replyEnv: () => ({ connected: pollingStore.uiState === 'connected', backendBlocking: pollingStore.uiBackendStatus === 'unreachable' }),
  })

  // sessions with an action in flight: their menu items are disabled (no double Start / Stop)
  const pending = shallowRef(new Set())
  async function withPending(id, fn) {
    if (pending.value.has(id)) return
    pending.value = new Set(pending.value).add(id)
    try { await fn() } finally {
      const next = new Set(pending.value)
      next.delete(id)
      pending.value = next
    }
  }
  const nameOf = (s) => s?.name || s?.session_id

  // ---- menu item builders (re-evaluated reactively by the open menu) ------------------------------
  function projectInfo(session) {
    const p = session?.project_id ? projectStore.getProject(session.project_id) : null
    if (!p) return null
    return { id: p.project_id, groups: p.kanban_groups || [], assignments: p.kanban_group_assignments || {} }
  }
  // `panel` (issue #2485): the turn panel's session menu (no Show last turn / Select entries, adds Permission mode)
  function sessionItems(sessionId, { panel = false } = {}) {
    const s = sessionStore.getSession(sessionId)
    if (!s) return []
    // issue #2593: the menu asks for the (cached 5 s) resource / link count on every open; the item appears once it is known
    if (!panel) queueMicrotask(() => tray.ensureFresh(sessionId))
    const items = sessionMenuItems(s, {
      unread: sessionStore.isUnreviewed(sessionId), project: projectInfo(s), panel,
      ...(panel ? {} : { resourceCount: tray.countOf(sessionId) }),
      ...(selection && !panel ? { selectable: true, descendants: Math.max(0, selection.subtreeOf(sessionId).length - 1) } : {}),
    })
    if (!pending.value.has(sessionId)) return items
    return items.map((it) => (it.divider || it.heading ? it : { ...it, disabled: true, hint: 'Working…' }))
  }
  /** The turn panel's menu entry for a session (the header "…" button feeds it to PortfolioMenuButton). */
  const panelMenuProps = (sessionId) => ({
    getItems: () => sessionItems(sessionId, { panel: true }),
    onSelect: (key, ctx) => runSession(key, sessionId, ctx),
  })
  /** Open the permission mode picker (radio items of the same menu component) over the panel. */
  function openModePicker(sessionId, anchorEl) {
    if (!anchorEl) return
    const s = sessionStore.getSession(sessionId)
    menus.open({
      id: `pm:${sessionId}`, anchorEl, layer: 'panel', label: `Permission mode of ${nameOf(s) || sessionId}`,
      getItems: () => permissionModeItems(sessionStore.getSession(sessionId)),
      onSelect: (key, ctx) => runSession(key, sessionId, ctx),
    })
  }
  function projectItems(projectId) {
    const p = projectStore.getProject(projectId)
    if (!p) return null
    const items = projectMenuItems({
      project: { id: projectId },
      stopCount: fleet.stopCount(projectId),
      resumeCount: fleet.resumeCount(projectId),
      scopedToThis: getScope() === projectId,
      ...(selection ? { selectCount: shownIdsOfProject(projectId).length } : {}),
    })
    if (!items || !fleet.isBusy(projectId)) return items
    return items.map((it) => (it.key === 'resume' || it.key === 'stop-all' ? { ...it, disabled: true, hint: 'In progress' } : it))
  }
  function groupItems(row) {
    const p = row.projectId ? projectStore.getProject(row.projectId) : null
    const groups = p?.kanban_groups || []
    const index = groups.findIndex((g) => g.group_id === row.groupId)
    if (!p || index < 0) return null
    return groupMenuItems({ group: row, index, count: groups.length, ...(selection ? { selectCount: row.items.length } : {}) })
  }

  const shownIdsOfProject = (projectId) => selection.model.shownIds.filter((id) => selection.model.projectOf.get(id) === projectId)

  // ---- session ------------------------------------------------------------------------------------
  async function runSession(key, sessionId, ctx = null) {
    const s = sessionStore.getSession(sessionId)
    if (!s) return
    const name = nameOf(s)
    const fail = (verb, e) => toast.push({ kind: 'danger', text: `Could not ${verb} ${name}: ${errText(e)}` })
    switch (key) {
      case 'open': router.push({ name: 'session', params: { sessionId } }); return
      case 'show-turn': turnPanel.open(sessionId, { opener: ctx?.returnFocus ?? ctx?.opener ?? null }); return
      case 'resources-links': turnPanel.open(sessionId, { opener: ctx?.returnFocus ?? ctx?.opener ?? null, tray: 'resources', focusFilter: true }); return
      case 'permission-mode': openModePicker(sessionId, ctx?.returnFocus ?? ctx?.opener ?? null); return
      case 'select': selection?.enter([sessionId]); return
      case 'select-subtree': selection?.enter(selection.subtreeOf(sessionId)); return
      case 'edit': router.push(`/settings/session/${sessionId}/general`); return
      case 'manage': uiStore.showModal('manage-session', { session: s, fromPortfolio: true, notify: (t) => toast.push(t) }); return
      case 'new-from-config':
        try { await sessionStore.fetchSessionDetails(sessionId) } catch (e) { console.error('Failed to refresh session before seeding:', e) }
        if (sessionStore.getSession(sessionId)) router.push(buildSeedSessionRoute(sessionStore.getSession(sessionId)))
        return
      case 'mark-read':
      case 'mark-unread':
        return withPending(sessionId, async () => {
          try {
            if (key === 'mark-read') await sessionStore.markRead(sessionId); else await sessionStore.markUnread(sessionId)
            toast.push({ kind: 'success', text: key === 'mark-read' ? 'Marked read' : 'Marked unread' })
          } catch (e) { fail(key === 'mark-read' ? 'mark read' : 'mark unread', e) }
        })
      case 'start':
        return withPending(sessionId, async () => {
          try { await sessionStore.startSession(sessionId); toast.push({ kind: 'success', text: `Started ${name}` }) } catch (e) { fail('start', e) }
        })
      case 'stop':
        // not recorded in the fleet snapshot: only Stop all / Stop selected feed Resume
        return withPending(sessionId, async () => {
          try { await sessionStore.terminateSession(sessionId); toast.push({ kind: 'success', text: `Stopped ${name}` }) } catch (e) { fail('stop', e) }
        })
      case 'force-stop':
        // issue #2584: terminate on a stuck TERMINATING session finishes the termination (idempotent)
        return withPending(sessionId, async () => {
          try { await sessionStore.terminateSession(sessionId); toast.push({ kind: 'success', text: `Force stopped ${name}` }) } catch (e) { fail('force stop', e) }
        })
      case 'restart':
        return withPending(sessionId, async () => {
          try {
            const res = await sessionStore.restartSession(sessionId)
            if (res?.success === false) fail('restart', new Error(res.error || res.detail || 'Failed to restart session'))
            else toast.push({ kind: 'success', text: `Restarted ${name}` })
          } catch (e) { fail('restart', e) }
        })
      default:
        if (key.startsWith('mode:')) {
          const mode = key.slice(5)
          return withPending(sessionId, async () => {
            try {
              await sessionStore.setPermissionMode(sessionId, mode)
              toast.push({ kind: 'success', text: `${name}: ${permissionModeLabel(mode)} permission mode` })
            } catch (e) { toast.push({ kind: 'danger', text: `Could not set the permission mode of ${name}: ${errText(e)}` }) }
          })
        }
        if (key.startsWith('move:')) {
          const gid = key.slice(5)
          const p = s.project_id ? projectStore.getProject(s.project_id) : null
          if (!p) return
          const label = gid === 'unassigned' ? 'Unassigned' : (p.kanban_groups || []).find((g) => g.group_id === gid)?.name || gid
          return withPending(sessionId, async () => {
            try {
              await projectStore.assignSessionKanbanGroup(p.project_id, sessionId, gid === 'unassigned' ? null : gid)
              toast.push({ kind: 'success', text: `Moved ${name} to ${label}` })
            } catch (e) { fail('move', e) }
          })
        }
    }
  }

  // ---- project ------------------------------------------------------------------------------------
  async function runProject(key, projectId, { returnFocus = null } = {}) {
    const p = projectStore.getProject(projectId)
    if (!p) return
    switch (key) {
      case 'new-session': router.push(`/settings/session/__new__/general?project_id=${projectId}`); return
      case 'edit-project': uiStore.showModal('edit-project', { project: p }); return
      case 'only-project': router.push({ path: '/portfolio', query: { project: projectId } }); return
      case 'select-all': selection?.enter(shownIdsOfProject(projectId)); return
      case 'stop-all': fleet.askStop([projectId], { returnFocus }); return
      case 'resume': await fleet.askResume([projectId], { returnFocus }); return
    }
  }

  // ---- custom group -------------------------------------------------------------------------------
  async function runGroup(key, row, { returnFocus = null } = {}) {
    const p = projectStore.getProject(row.projectId)
    const group = (p?.kanban_groups || []).find((g) => g.group_id === row.groupId)
    if (!p || !group) return
    if (key === 'select-all') { selection?.enter(row.items.map((it) => it.id)); return }
    if (key === 'move-up' || key === 'move-down') {
      try {
        await projectStore.moveKanbanGroup(p.project_id, group.group_id, key === 'move-up' ? -1 : 1)
        toast.push({ kind: 'success', text: `Moved group ${key === 'move-up' ? 'up' : 'down'}` })
      } catch (e) { toast.push({ kind: 'danger', text: `Could not move group ${group.name}: ${errText(e)}` }) }
      return
    }
    if (key === 'rename-group') {
      confirm.ask({
        id: `rename:${p.project_id}:${group.group_id}`,
        kind: 'custom',
        context: p.name,
        text: 'Rename group',
        confirmLabel: 'Rename',
        fields: [{ key: 'name', label: 'name', type: 'text', initial: group.name || '', maxLength: 100 }],
        validate: (v) => {
          const next = String(v.name ?? '').trim()
          if (!next) return 'Name cannot be empty.'
          if (next === group.name) return 'Enter a different name.'
          return null
        },
        onConfirm: async (v) => {
          const next = String(v.name).trim()
          try {
            await projectStore.renameKanbanGroup(p.project_id, group.group_id, next)
            toast.push({ kind: 'success', text: `Renamed group to ${next}` })
          } catch (e) { toast.push({ kind: 'danger', text: `Could not rename group ${group.name}: ${errText(e)}` }) }
        },
      }, { returnFocus })
    }
  }

  // ---- selection batch (issue #2458, P9): non-destructive operations on the selected AND shown sessions ----
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
  const names = (list) => list.map((id) => nameOf(sessionStore.getSession(id)) || id).join(', ')
  const batchBusy = ref(false)
  const batch = selection
    ? createPortfolioBatch({ selection, fleet, sessionStore, queueStore, legionStore, uiStore, toasts: toast, confirm, busyFlag: batchBusy })
    : null

  /** Mark read on every selected-shown unread session (concurrency 6). Selection is kept. */
  async function markReadSelected() {
    if (!selection || batchBusy.value) return
    const targets = [...selection.info.unread]
    if (targets.length === 0) return
    batchBusy.value = true
    const failed = []
    try {
      await pool(targets, 6, async (id) => {
        try { await sessionStore.markRead(id) } catch (e) { console.error('Mark read failed for', id, e); failed.push(id) }
      })
    } finally { batchBusy.value = false }
    if (failed.length === 0) toast.push({ kind: 'success', text: `Marked ${targets.length} read` })
    else toast.push({ kind: 'danger', text: `Marked ${targets.length - failed.length} of ${targets.length} read; ${failed.length} failed: ${names(failed)}` })
  }

  /** {enabled, reason} of Move to group for the current selection (D5). */
  function moveState() {
    if (!selection) return { enabled: false, reason: '' }
    const pids = selection.info.projects
    return moveAvailability(pids, pids.length === 1 ? projectInfoById(pids[0]) : null)
  }
  function projectInfoById(projectId) {
    const p = projectStore.getProject(projectId)
    return p ? { id: p.project_id, groups: p.kanban_groups || [], assignments: p.kanban_group_assignments || {} } : null
  }
  /** Menu items for Move to group (Unassigned + the project's groups, the common current group omitted). */
  function moveItems() {
    if (!moveState().enabled) return []
    const project = projectInfoById(selection.info.projects[0])
    return [{ key: 'move-h', heading: true, label: 'Move to group' }, ...moveTargetItems(project, selection.selectedShown)]
  }
  /** Move the selected-shown sessions into `gid` ('unassigned' = no group), one request at a time (each rewrites the project map). */
  async function moveSelected(gid) {
    if (!selection || batchBusy.value || !moveState().enabled) return
    const project = projectInfoById(selection.info.projects[0])
    const label = gid === 'unassigned' ? 'Unassigned' : project.groups.find((g) => g.group_id === gid)?.name || gid
    const targets = selection.selectedShown.filter((id) => (project.assignments[id] || 'unassigned') !== gid)
    if (targets.length === 0) { toast.push({ kind: 'info', text: `Already in ${label}` }); return }
    batchBusy.value = true
    const failed = []
    try {
      for (const id of targets) {
        try { await projectStore.assignSessionKanbanGroup(project.id, id, gid === 'unassigned' ? null : gid) } catch (e) { console.error('Move failed for', id, e); failed.push(id) }
      }
    } finally { batchBusy.value = false }
    if (failed.length === 0) toast.push({ kind: 'success', text: `Moved ${plural(targets.length, 'session', 'sessions')} to ${label}` })
    else toast.push({ kind: 'danger', text: `Moved ${targets.length - failed.length} of ${targets.length} to ${label}; ${failed.length} failed: ${names(failed)}` })
  }

  return {
    selection, batch, batchBusy, markReadSelected, moveState, moveItems, moveSelected,
    turnPanel, enabled: true, scopeInfo: () => ({ scope: getScope(), projectIds: getProjectIds() }), menus, toasts: toast, confirm, fleet, pending,
    sessionItems, panelMenuProps, openModePicker, projectItems, groupItems, runSession, runProject, runGroup,
  }
}

// Inert default for standalone mounts (rows render no menu button without a provider).
const INERT = Object.freeze({ enabled: false, turnPanel: INERT_TURN_PANEL })

export function providePortfolioActions(opts) {
  const actions = createPortfolioActions(opts)
  provide(PORTFOLIO_ACTIONS, actions)
  return actions
}

export function usePortfolioActionsInject() {
  return inject(PORTFOLIO_ACTIONS, INERT)
}
