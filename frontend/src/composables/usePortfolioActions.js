import { inject, provide, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useSessionStore, buildSeedSessionRoute } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useLegionStore } from '@/stores/legion'
import { useQueueStore } from '@/stores/queue'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { globalGroupMenuItems, globalGroupMoveItems, groupMenuItems, permissionModeItems, permissionModeLabel, projectMenuItems, sessionMenuItems } from '@/utils/portfolioMenus'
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

export function createPortfolioActions({ getScope = () => 'all', getProjectIds = () => [], toasts, selection = null, esc = null, hostRoute, rootSelector } = {}) {
  const router = useRouter()
  const route = useRoute()
  const projectStore = useProjectStore()
  const tray = usePortfolioTrayStore()
  const sessionStore = useSessionStore()
  const uiStore = useUIStore()
  const legionStore = useLegionStore()
  const queueStore = useQueueStore()
  const globalStore = useGlobalGroupsStore()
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
    ...(hostRoute ? { hostRoute } : {}), ...(rootSelector ? { rootSelector } : {}),
    isLoaded: () => uiStore.appDataStatus === 'loaded',
    sendMessage: (id, text, metadata) => pollingStore.sendMessageTo(id, text, metadata),
    isPhone: () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !!window.matchMedia(PHONE_QUERY).matches,
    // issue 2521: "Send when idle" = the session queue; reset_session is always false (a reply never resets the session)
    enqueueMessage: async (id, text, metadata) => {
      try { const item = await queueStore.enqueueMessage(id, text, false, metadata || null); return { ok: true, status: 200, error: null, queueId: item?.queue_id || null } } catch (err) {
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
      globalGroups: s.is_ephemeral ? null : { groups: globalStore.groups, current: s.global_group_id || null },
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
    if (row.kind === 'global') {
      const index = globalStore.groups.findIndex((g) => g.group_id === row.groupId)
      if (index < 0) return null
      return globalGroupMenuItems({ group: row, index, count: globalStore.groups.length, ...(selection ? { selectCount: row.items.length } : {}) })
    }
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
      case 'search-session': turnPanel.requestSearch(); return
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
        if (key === 'gnew') return newGlobalGroup({ assignIds: [sessionId], returnFocus: ctx?.returnFocus ?? ctx?.opener ?? null })
        if (key.startsWith('gmove:')) {
          const gid = key.slice(6)
          return withPending(sessionId, async () => {
            const r = await assignGlobal([sessionId], gid === 'none' ? null : gid)
            if (r) toast.push(r.updated.length ? { kind: 'success', text: gid === 'none' ? `Removed ${name} from its global group` : `Moved ${name} to ${globalStore.byId.get(gid)?.name || 'the global group'}` } : { kind: 'info', text: 'Already there' })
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
  async function runGroup(key, row, ctx = {}) {
    if (row.kind === 'global') return runGlobalGroup(key, row.groupId, { ...ctx, row })
    const { returnFocus = null } = ctx || {}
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
    if (key === 'promote-group') { promoteProjectGroup(p, group, { returnFocus }); return }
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

  // ---- promote a project group (issue #2554) ----------------------------------------------------------------
  /** Result toast with counts; "skipped" = sessions that already have another global group (never overwritten). */
  function reportPromote(r, groupName) {
    const parts = [`${plural(r.added, 'session', 'sessions')} added`]
    if (r.skipped) parts.push(`${r.skipped} skipped (already in another global group)`)
    if (r.alreadyMembers) parts.push(`${r.alreadyMembers} already in it`)
    toast.push({ kind: r.added || r.skipped || r.alreadyMembers ? 'success' : 'info', text: `${r.created ? 'Created' : 'Promoted to'} global group ${groupName}: ${parts.join(', ')}` })
  }
  /** Collision dialog: never auto-merges. "Add to existing group X" or "Create 'X (Project)'" (name editable). */
  function askPromoteCollision(p, group, existing, { returnFocus = null } = {}) {
    const alt = `${group.name} (${p.name})`.slice(0, 100)
    confirm.ask({
      id: `promote-collision:${p.project_id}:${group.group_id}`,
      kind: 'custom',
      context: 'Promote to global group',
      text: `A global group named "${existing.name}" already exists.`,
      confirmLabel: `Add to existing group ${existing.name}`,
      secondaryLabel: `Create '${alt}'`,
      onConfirm: () => runPromote(p, group, { mode: 'merge', groupId: existing.group_id }),
      onSecondary: () => runPromote(p, group, { mode: 'create', name: alt }),
    }, { returnFocus })
  }
  async function runPromote(p, group, { mode, groupId = null, name = null }, { returnFocus = null } = {}) {
    try {
      const r = await globalStore.promote({ projectId: p.project_id, projectGroupId: group.group_id, mode, groupId, name })
      reportPromote(r, r.group?.name || name || group.name)
    } catch (e) {
      const d = e?.data?.detail
      if (e?.status === 409 && d?.code === 'name_taken') {
        const existing = globalStore.byId.get(d.existing_group_id) || globalStore.findByName(name || group.name)
        if (existing) { askPromoteCollision(p, group, existing, { returnFocus }); return }
      }
      toast.push({ kind: 'danger', text: `Could not promote group ${group.name}: ${d?.message || errText(e)}` })
      resync()
    }
  }
  /** "Promote to global group…": a group already promoted from this one is reused; a free name creates directly. */
  function promoteProjectGroup(p, group, { returnFocus = null } = {}) {
    const reused = globalStore.groups.find((g) => g.promoted_from?.project_id === p.project_id && g.promoted_from?.group_id === group.group_id)
    const clash = !reused && globalStore.findByName(group.name)
    if (clash) { askPromoteCollision(p, group, clash, { returnFocus }); return }
    return runPromote(p, group, { mode: 'create' }, { returnFocus })
  }

  // ---- global groups (issue #2552) ------------------------------------------------------------------------
  /** Refetch the definitions after a failed write (stale list, group gone); never throws. */
  const resync = () => globalStore.fetchGroups().catch(() => {})
  const projectCountText = (ids) => {
    const real = new Set()
    let none = false
    for (const id of ids) {
      const pid = sessionStore.getSession(id)?.project_id
      if (pid && projectStore.getProject(pid)) real.add(pid); else none = true
    }
    const parts = []
    if (real.size || !none) parts.push(plural(real.size, 'project', 'projects'))
    if (none) parts.push('no project')
    return parts.join(' and ')
  }
  /** One assign request; the failure toast refetches the list (AC6). Resolves the result or null. */
  async function assignGlobal(ids, groupId) {
    try { return await globalStore.assignMembers(ids, groupId) } catch (e) {
      toast.push({ kind: 'danger', text: `Could not change the global group: ${errText(e)}` })
      resync()
      return null
    }
  }
  const membersOf = (groupId) => [...sessionStore.sessions.values()].filter((s) => !s.is_ephemeral && s.global_group_id === groupId).map((s) => s.session_id)
  /** Name dialog; creates the group, then assigns `assignIds` (if any) in one request. Resolves nothing (toasts the outcome). */
  function newGlobalGroup({ assignIds = [], returnFocus = null } = {}) {
    confirm.ask({
      id: 'new-global-group',
      kind: 'custom',
      context: 'Global group',
      text: assignIds.length ? `New global group for ${plural(assignIds.length, 'session', 'sessions')}` : 'New global group',
      confirmLabel: assignIds.length ? 'Create and move' : 'Create',
      fields: [{ key: 'name', label: 'name', type: 'text', initial: '', maxLength: 100 }],
      validate: (v) => {
        return globalStore.nameError(v.name)
      },
      onConfirm: async (v) => {
        const next = String(v.name).trim()
        let group
        try { group = await globalStore.createGroup(next) } catch (e) {
          toast.push({ kind: 'danger', text: `Could not create global group ${next}: ${errText(e)}` })
          resync()
          return
        }
        if (!assignIds.length) { toast.push({ kind: 'success', text: `Created global group ${group.name}` }); return }
        const r = await assignGlobal(assignIds, group.group_id)
        if (r) reportMove(r, assignIds, group.name, group.group_id)
      },
    }, { returnFocus })
  }
  /** Toast of a batch move: success text, or the partial failures listed by session name. */
  function reportMove(r, ids, label, groupId) {
    const notMoved = [...r.missing, ...r.rejected]
    const where = groupId === null ? 'from their global group' : `to ${label}`
    if (notMoved.length) {
      toast.push({ kind: 'danger', text: `Moved ${r.updated.length} of ${ids.length} ${where}; ${notMoved.length} not moved: ${names(notMoved)}` })
      resync()
    } else if (r.updated.length === 0) toast.push({ kind: 'info', text: groupId === null ? 'None of them had a global group' : `Already in ${label}` })
    else if (groupId === null) toast.push({ kind: 'success', text: `Removed ${plural(r.updated.length, 'session', 'sessions')} from their global group (${projectCountText(r.updated)})` })
    else toast.push({ kind: 'success', text: `Moved ${plural(r.updated.length, 'session', 'sessions')} to ${label} (${projectCountText(r.updated)})` })
  }
  /** Group management by id: used by the row menu and the Options "Global groups" manager. */
  async function runGlobalGroup(key, groupId, { returnFocus = null, row = null } = {}) {
    const group = globalStore.byId.get(groupId)
    if (!group) { if (key !== 'new') { toast.push({ kind: 'warning', text: 'That global group no longer exists.' }); resync() } }
    if (key === 'new') return newGlobalGroup({ returnFocus })
    if (!group) return
    if (key === 'select-all') { selection?.enter((row ? row.items.map((it) => it.id) : selection.model.shownIds.filter((id) => sessionStore.getSession(id)?.global_group_id === groupId))); return }
    if (key === 'move-up' || key === 'move-down') {
      try {
        await globalStore.moveGroup(groupId, key === 'move-up' ? -1 : 1)
        toast.push({ kind: 'success', text: `Moved group ${key === 'move-up' ? 'up' : 'down'}` })
      } catch (e) { toast.push({ kind: 'danger', text: `Could not move group ${group.name}: ${errText(e)}` }); resync() }
      return
    }
    if (key === 'rename-group') {
      confirm.ask({
        id: `rename-global:${groupId}`, kind: 'custom', context: 'Global group', text: 'Rename global group', confirmLabel: 'Rename',
        fields: [{ key: 'name', label: 'name', type: 'text', initial: group.name || '', maxLength: 100 }],
        validate: (v) => {
          const next = String(v.name ?? '').trim()
          if (next && next === group.name) return 'Enter a different name.'
          return globalStore.nameError(next, groupId)
        },
        onConfirm: async (v) => {
          const next = String(v.name).trim()
          try { await globalStore.renameGroup(groupId, next); toast.push({ kind: 'success', text: `Renamed global group to ${next}` }) } catch (e) {
            toast.push({ kind: 'danger', text: `Could not rename global group ${group.name}: ${errText(e)}` })
            resync()
          }
        },
      }, { returnFocus })
      return
    }
    if (key === 'delete-group') {
      const ids = membersOf(groupId)
      confirm.ask({
        id: `delete-global:${groupId}`, kind: 'custom', context: 'Global group', danger: true, confirmLabel: 'Delete group',
        text: deleteText(group.name, ids),
        onConfirm: async () => {
          try { await globalStore.deleteGroup(groupId); toast.push({ kind: 'success', text: `Deleted global group ${group.name}` }) } catch (e) {
            toast.push({ kind: 'danger', text: `Could not delete global group ${group.name}: ${errText(e)}` })
            resync()
          }
        },
      }, { returnFocus })
    }
  }
  /** "Delete 'X'? N sessions in M projects will have no global group. The sessions are not deleted." */
  function deleteText(name, ids) {
    if (ids.length === 0) return `Delete '${name}'? It has no sessions.`
    return `Delete '${name}'? ${plural(ids.length, 'session', 'sessions')} in ${projectCountText(ids)} will have no global group. The sessions are not deleted.`
  }

  // ---- selection batch (issue #2458, P9): non-destructive operations on the selected AND shown sessions ----
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
  const names = (list) => list.map((id) => nameOf(sessionStore.getSession(id)) || id).join(', ')
  const batchBusy = ref(false)
  const batch = selection
    ? createPortfolioBatch({ selection, fleet, sessionStore, queueStore, legionStore, uiStore, toasts: toast, confirm, busyFlag: batchBusy })
    : null

  /**
   * Mark read / Mark unread on the selected-shown sessions that are not already in that state (the single-session store actions, concurrency 6;
   * no batch endpoint). Selection is kept. The toast names how many changed and how many were already in that state.
   */
  async function markReadStateSelected(kind) {
    if (!selection || batchBusy.value) return
    const read = kind === 'read'
    const targets = [...(read ? selection.info.unread : selection.info.read)]
    if (targets.length === 0) return
    const unchanged = (read ? selection.info.read : selection.info.unread).length
    const word = read ? 'read' : 'unread'
    const act = read ? sessionStore.markRead : sessionStore.markUnread
    batchBusy.value = true
    const failed = []
    try {
      await pool(targets, 6, async (id) => {
        try { await act(id) } catch (e) { console.error(`Mark ${word} failed for`, id, e); failed.push(id) }
      })
    } finally { batchBusy.value = false }
    const tail = unchanged > 0 ? `; ${unchanged} already ${word}` : ''
    if (failed.length === 0) toast.push({ kind: 'success', text: `Marked ${targets.length} ${word}${tail}` })
    else toast.push({ kind: 'danger', text: `Marked ${targets.length - failed.length} of ${targets.length} ${word}; ${failed.length} failed: ${names(failed)}${tail}` })
  }
  const markReadSelected = () => markReadStateSelected('read')
  const markUnreadSelected = () => markReadStateSelected('unread')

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
    return [{ key: 'move-h', heading: true, label: 'Move to project group' }, ...moveTargetItems(project, selection.selectedShown)]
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

  /** Move to global group: any selection (mixed projects, project-less included), enabled while something is shown. */
  const moveGlobalState = () => (selection && selection.shownCount > 0 ? { enabled: true, reason: '' } : { enabled: false, reason: 'Select sessions first' })
  function moveGlobalItems() {
    if (!moveGlobalState().enabled) return []
    return [{ key: 'gmove-h', heading: true, label: 'Move to global group' },
      ...globalGroupMoveItems(globalStore.groups, selection.selectedShown.map((id) => sessionStore.getSession(id)?.global_group_id || null))]
  }
  /** `key` = a `gmove:` / `gnew` menu key: ONE request for the whole selection. */
  async function moveGlobalSelected(key) {
    if (!selection || batchBusy.value || !moveGlobalState().enabled) return
    const ids = [...selection.selectedShown]
    if (key === 'gnew') return newGlobalGroup({ assignIds: ids })
    const gid = key.slice('gmove:'.length)
    const groupId = gid === 'none' ? null : gid
    batchBusy.value = true
    try {
      const r = await assignGlobal(ids, groupId)
      if (r) reportMove(r, ids, globalStore.byId.get(groupId)?.name || 'the global group', groupId)
    } finally { batchBusy.value = false }
  }

  return {
    selection, batch, batchBusy, markReadSelected, markUnreadSelected, moveState, moveItems, moveSelected,
    moveGlobalState, moveGlobalItems, moveGlobalSelected, newGlobalGroup, runGlobalGroup, deleteText, assignGlobal,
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
