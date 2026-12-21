import { inject, provide, shallowRef } from 'vue'
import { useRouter } from 'vue-router'
import { useProjectStore } from '@/stores/project'
import { useSessionStore, buildSeedSessionRoute } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useLegionStore } from '@/stores/legion'
import { useQueueStore } from '@/stores/queue'
import { groupMenuItems, projectMenuItems, sessionMenuItems } from '@/utils/portfolioMenus'
import { createPortfolioMenu } from './usePortfolioMenu'
import { createPortfolioConfirm } from './usePortfolioConfirm'
import { usePortfolioToastsLifecycle } from './usePortfolioToasts'
import { createPortfolioFleet } from './usePortfolioFleet'

// Portfolio actions (issue #2441, P8): the controllers (menu, toasts, confirm bar, fleet) and thin
// action functions over the existing stores, provided once by PortfolioView so P9 (selection) reuses
// the same menu / confirm / toast slots. Every failure toast is persistent and names the session.
export const PORTFOLIO_ACTIONS = Symbol('portfolio-actions')

const errText = (e) => e?.data?.detail || e?.message || String(e)

export function createPortfolioActions({ getScope = () => 'all', getProjectIds = () => [], toasts } = {}) {
  const router = useRouter()
  const projectStore = useProjectStore()
  const sessionStore = useSessionStore()
  const uiStore = useUIStore()
  const legionStore = useLegionStore()
  const queueStore = useQueueStore()
  const menus = createPortfolioMenu()
  const toast = toasts ?? usePortfolioToastsLifecycle()
  const confirm = createPortfolioConfirm({
    onRefused: () => toast.push({ kind: 'warning', text: 'An operation is already in progress. Wait for it to finish.' }),
  })
  const fleet = createPortfolioFleet({ legionStore, sessionStore, queueStore, projectStore, uiStore, toasts: toast, confirm })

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
  function sessionItems(sessionId) {
    const s = sessionStore.getSession(sessionId)
    if (!s) return []
    const items = sessionMenuItems(s, { unread: sessionStore.isUnreviewed(sessionId), project: projectInfo(s) })
    if (!pending.value.has(sessionId)) return items
    return items.map((it) => (it.divider || it.heading ? it : { ...it, disabled: true, hint: 'Working…' }))
  }
  function projectItems(projectId) {
    const p = projectStore.getProject(projectId)
    if (!p) return null
    const items = projectMenuItems({
      project: { id: projectId },
      stopCount: fleet.stopCount(projectId),
      resumeCount: fleet.resumeCount(projectId),
      scopedToThis: getScope() === projectId,
    })
    if (!items || !fleet.isBusy(projectId)) return items
    return items.map((it) => (it.key === 'resume' || it.key === 'stop-all' ? { ...it, disabled: true, hint: 'In progress' } : it))
  }
  function groupItems(row) {
    const p = row.projectId ? projectStore.getProject(row.projectId) : null
    const groups = p?.kanban_groups || []
    const index = groups.findIndex((g) => g.group_id === row.groupId)
    if (!p || index < 0) return null
    return groupMenuItems({ group: row, index, count: groups.length })
  }

  // ---- session ------------------------------------------------------------------------------------
  async function runSession(key, sessionId, { returnFocus = null } = {}) {
    const s = sessionStore.getSession(sessionId)
    if (!s) return
    const name = nameOf(s)
    const fail = (verb, e) => toast.push({ kind: 'danger', text: `Could not ${verb} ${name}: ${errText(e)}` })
    switch (key) {
      case 'open': router.push({ name: 'session', params: { sessionId } }); return
      case 'edit': router.push(`/settings/session/${sessionId}/general`); return
      case 'manage': uiStore.showModal('manage-session', { session: s }); return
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
      case 'restart':
        return withPending(sessionId, async () => {
          try {
            const res = await sessionStore.restartSession(sessionId)
            if (res?.success === false) fail('restart', new Error(res.error || res.detail || 'Failed to restart session'))
            else toast.push({ kind: 'success', text: `Restarted ${name}` })
          } catch (e) { fail('restart', e) }
        })
      default:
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
    void returnFocus
  }

  // ---- project ------------------------------------------------------------------------------------
  async function runProject(key, projectId, { returnFocus = null } = {}) {
    const p = projectStore.getProject(projectId)
    if (!p) return
    switch (key) {
      case 'new-session': router.push(`/settings/session/__new__/general?project_id=${projectId}`); return
      case 'edit-project': uiStore.showModal('edit-project', { project: p }); return
      case 'only-project': router.push({ path: '/portfolio', query: { project: projectId } }); return
      case 'stop-all': fleet.askStop([projectId], { returnFocus }); return
      case 'resume': await fleet.askResume([projectId], { returnFocus }); return
    }
  }

  // ---- custom group -------------------------------------------------------------------------------
  async function runGroup(key, row, { returnFocus = null } = {}) {
    const p = projectStore.getProject(row.projectId)
    const group = (p?.kanban_groups || []).find((g) => g.group_id === row.groupId)
    if (!p || !group) return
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

  return {
    enabled: true, scopeInfo: () => ({ scope: getScope(), projectIds: getProjectIds() }), menus, toasts: toast, confirm, fleet, pending,
    sessionItems, projectItems, groupItems, runSession, runProject, runGroup,
  }
}

// Inert default for standalone mounts (rows render no menu button without a provider).
const INERT = Object.freeze({ enabled: false })

export function providePortfolioActions(opts) {
  const actions = createPortfolioActions(opts)
  provide(PORTFOLIO_ACTIONS, actions)
  return actions
}

export function usePortfolioActionsInject() {
  return inject(PORTFOLIO_ACTIONS, INERT)
}
