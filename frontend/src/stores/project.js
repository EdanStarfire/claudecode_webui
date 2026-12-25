import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { api } from '../utils/api'
import { compareAgents } from '../utils/agentSort'

/**
 * Issue #1828: shared reason ordering for the cross-project attention badge, used by both
 * getAttentionSummary() below and BreadcrumbNavHeader.vue's dot-cluster rendering so the two
 * can't drift out of sync.
 */
export const ATTENTION_REASON_ORDER = ['waiting', 'unread', 'error']

/**
 * Project Store - Manages project state and operations
 */
export const useProjectStore = defineStore('project', () => {
  // ========== STATE ==========

  // Projects map (projectId -> ProjectData)
  const projects = ref(new Map())

  // Current project selection (for Legion timeline/hierarchy views)
  const currentProjectId = ref(null)

  // ========== COMPUTED ==========

  const currentProject = computed(() =>
    projects.value.get(currentProjectId.value)
  )

  // Ordered projects - sorted by order property
  const orderedProjects = computed(() =>
    Array.from(projects.value.values())
      .sort((a, b) => a.order - b.order)
  )

  // ========== ACTIONS ==========

  /**
   * Fetch all projects from backend
   */
  async function fetchProjects() {
    try {
      const data = await api.get('/api/projects')

      // Clear and rebuild projects map
      projects.value.clear()
      data.projects.forEach(project => {
        projects.value.set(project.project_id, project)
      })

      console.log(`Loaded ${projects.value.size} projects`)
      return data.projects
    } catch (error) {
      console.error('Failed to fetch projects:', error)
      throw error
    }
  }

  /**
   * Create a new project
   */
  async function createProject(name, workingDirectory, options = {}) {
    try {
      const response = await api.post('/api/projects', {
        name,
        working_directory: workingDirectory,
        ...options
      })

      const project = response.project

      // Add to projects map
      projects.value.set(project.project_id, project)

      // Trigger reactivity
      projects.value = new Map(projects.value)

      console.log(`Created project ${project.project_id}`)
      return project
    } catch (error) {
      console.error('Failed to create project:', error)
      throw error
    }
  }

  /**
   * Update project (name, expansion state)
   */
  async function updateProject(projectId, updates) {
    try {
      await api.put(`/api/projects/${projectId}`, updates)

      // Update local cache
      updateProjectLocal(projectId, updates)

      console.log(`Updated project ${projectId}`, updates)
    } catch (error) {
      console.error('Failed to update project:', error)
      throw error
    }
  }

  /**
   * Update project locally (from WebSocket or after API call)
   */
  function updateProjectLocal(projectId, updates) {
    const project = projects.value.get(projectId)
    if (project) {
      Object.assign(project, updates)
    } else {
      projects.value.set(projectId, updates)
    }
    // Trigger reactivity
    projects.value = new Map(projects.value)
  }

  /**
   * Delete a project
   */
  async function deleteProject(projectId) {
    try {
      await api.delete(`/api/projects/${projectId}`)

      // Remove from map
      projects.value.delete(projectId)

      // Trigger reactivity
      projects.value = new Map(projects.value)

      // Clear current project if deleted
      if (currentProjectId.value === projectId) {
        currentProjectId.value = null
      }

      console.log(`Deleted project ${projectId}`)
    } catch (error) {
      console.error('Failed to delete project:', error)
      throw error
    }
  }

  /**
   * Toggle project expansion state
   */
  async function toggleExpansion(projectId) {
    try {
      const response = await api.put(`/api/projects/${projectId}/toggle-expansion`)

      // Update local cache
      const project = projects.value.get(projectId)
      if (project) {
        project.is_expanded = response.is_expanded

        // Trigger reactivity
        projects.value = new Map(projects.value)
      }

      return response.is_expanded
    } catch (error) {
      console.error('Failed to toggle expansion:', error)
      throw error
    }
  }

  /**
   * Reorder projects
   */
  async function reorderProjects(projectIds) {
    try {
      await api.put('/api/projects/reorder', { project_ids: projectIds })

      // Update orders locally
      projectIds.forEach((id, index) => {
        const project = projects.value.get(id)
        if (project) {
          project.order = index
        }
      })

      // Trigger reactivity
      projects.value = new Map(projects.value)

      console.log('Reordered projects', projectIds)
    } catch (error) {
      console.error('Failed to reorder projects:', error)
      throw error
    }
  }

  /**
   * Reorder sessions within a project
   */
  async function reorderSessionsInProject(projectId, sessionIds) {
    try {
      await api.put(`/api/projects/${projectId}/sessions/reorder`, {
        session_ids: sessionIds
      })

      // Update local state
      const project = projects.value.get(projectId)
      if (project) {
        project.session_ids = sessionIds
        // Trigger reactivity
        projects.value = new Map(projects.value)
      }

      console.log(`Reordered sessions in project ${projectId}`, sessionIds)
    } catch (error) {
      console.error('Failed to reorder sessions:', error)
      throw error
    }
  }

  /**
   * Create a new kanban priority group in a project (issue #1722).
   * The endpoint returns the full project (unlike other kanban-group actions) so we can
   * patch in the server-generated group_id immediately rather than guessing it locally.
   */
  async function createKanbanGroup(projectId, name) {
    try {
      const response = await api.post(`/api/projects/${projectId}/kanban-groups`, { name })

      if (response.project) {
        updateProjectLocal(projectId, response.project)
      }

      console.log(`Created kanban group in project ${projectId}`, name)
      return response.project
    } catch (error) {
      console.error('Failed to create kanban group:', error)
      throw error
    }
  }

  /**
   * Rename a kanban priority group (issue #1722)
   */
  async function renameKanbanGroup(projectId, groupId, name) {
    try {
      await api.put(`/api/projects/${projectId}/kanban-groups/${groupId}`, { name })

      const project = projects.value.get(projectId)
      if (project) {
        const group = (project.kanban_groups || []).find(g => g.group_id === groupId)
        if (group) group.name = name
        projects.value = new Map(projects.value)
      }

      console.log(`Renamed kanban group ${groupId} in project ${projectId}`, name)
    } catch (error) {
      console.error('Failed to rename kanban group:', error)
      throw error
    }
  }

  /**
   * Delete a kanban priority group; assigned sessions fall back to Unassigned (issue #1722)
   */
  async function deleteKanbanGroup(projectId, groupId) {
    try {
      await api.delete(`/api/projects/${projectId}/kanban-groups/${groupId}`)

      const project = projects.value.get(projectId)
      if (project) {
        project.kanban_groups = (project.kanban_groups || []).filter(g => g.group_id !== groupId)
        const assignments = { ...(project.kanban_group_assignments || {}) }
        for (const [sessionId, gid] of Object.entries(assignments)) {
          if (gid === groupId) delete assignments[sessionId]
        }
        project.kanban_group_assignments = assignments
        projects.value = new Map(projects.value)
      }

      console.log(`Deleted kanban group ${groupId} in project ${projectId}`)
    } catch (error) {
      console.error('Failed to delete kanban group:', error)
      throw error
    }
  }

  /**
   * Reorder kanban priority groups (issue #1722)
   */
  async function reorderKanbanGroups(projectId, groupIds) {
    try {
      await api.put(`/api/projects/${projectId}/kanban-groups/reorder`, { group_ids: groupIds })

      const project = projects.value.get(projectId)
      if (project) {
        const groupsById = new Map((project.kanban_groups || []).map(g => [g.group_id, g]))
        project.kanban_groups = groupIds.map(id => groupsById.get(id)).filter(Boolean)
        projects.value = new Map(projects.value)
      }

      console.log(`Reordered kanban groups in project ${projectId}`, groupIds)
    } catch (error) {
      console.error('Failed to reorder kanban groups:', error)
      throw error
    }
  }

  /**
   * Whether a custom group can move one place in `direction` (-1 up, +1 down).
   */
  function canMoveKanbanGroup(projectId, groupId, direction) {
    const groups = projects.value.get(projectId)?.kanban_groups || []
    const idx = groups.findIndex(g => g.group_id === groupId)
    const target = idx + direction
    return idx >= 0 && target >= 0 && target < groups.length
  }

  /**
   * Move a custom group one place up (-1) or down (+1) and persist the order
   * (issue #2441: extracted from ProjectOverview). No-op at the edges or for an
   * unknown project / group; rejects when the reorder request fails.
   */
  async function moveKanbanGroup(projectId, groupId, direction) {
    const project = projects.value.get(projectId)
    if (!project) return
    const groups = [...(project.kanban_groups || [])]
    const idx = groups.findIndex(g => g.group_id === groupId)
    const target = idx + direction
    if (idx < 0 || target < 0 || target >= groups.length) return
    ;[groups[idx], groups[target]] = [groups[target], groups[idx]]
    await reorderKanbanGroups(projectId, groups.map(g => g.group_id))
  }

  /**
   * Move a session into a kanban group, or clear its assignment (null/'unassigned') (issue #1722)
   */
  async function assignSessionKanbanGroup(projectId, sessionId, groupId) {
    try {
      await api.put(`/api/projects/${projectId}/sessions/${sessionId}/kanban-group`, {
        group_id: groupId
      })

      const project = projects.value.get(projectId)
      if (project) {
        const assignments = { ...(project.kanban_group_assignments || {}) }
        if (groupId === null || groupId === undefined || groupId === 'unassigned') {
          delete assignments[sessionId]
        } else {
          assignments[sessionId] = groupId
        }
        project.kanban_group_assignments = assignments
        projects.value = new Map(projects.value)
      }

      console.log(`Assigned session ${sessionId} to kanban group ${groupId} in project ${projectId}`)
    } catch (error) {
      console.error('Failed to assign session to kanban group:', error)
      throw error
    }
  }

  /**
   * Get status bar segments for a project's sessions (for the breadcrumb project status bar)
   * Returns array of { status: 'active'|'idle'|'waiting'|'error'|'none', flex: number }
   */
  function getStatusBarSegments(projectId, sessionStore, sortMode) {
    const project = projects.value.get(projectId)
    if (!project || !project.session_ids || project.session_ids.length === 0) {
      return [{ status: 'none', flex: 1 }]
    }

    // Build a set of all child IDs so we can identify top-level sessions
    const allChildIds = new Set()
    const sessionMap = new Map()
    for (const sid of project.session_ids) {
      const session = sessionStore.getSession(sid)
      if (session) {
        sessionMap.set(sid, session)
        if (session.child_minion_ids) {
          for (const cid of session.child_minion_ids) {
            allChildIds.add(cid)
          }
        }
      }
    }

    // Top-level sessions sorted by the same mode as the breadcrumb dropdown/MinionTree
    const topLevel = Array.from(sessionMap.values())
      .filter(s => !allChildIds.has(s.session_id))
      .sort((a, b) => compareAgents(sortMode, a, b, {
        nameOf: s => s.name,
        orderOf: s => s.order,
        idOf: s => s.session_id,
      }))

    if (topLevel.length === 0 && sessionMap.size === 0) {
      return [{ status: 'none', flex: 1 }]
    }

    // Walk hierarchy depth-first: parent segment, then children segments
    function sessionStatus(session) {
      if (session.state === 'active' && session.is_processing) return 'active'
      if (session.state === 'active') return 'idle'
      if (session.state === 'paused') return 'waiting'
      if (session.state === 'error') return 'error'
      return 'none'
    }

    function walkTree(session, segments) {
      segments.push({ status: sessionStatus(session), flex: 1, name: session.name || null, unread: sessionStore.isUnreviewed(session.session_id) })
      if (session.child_minion_ids) {
        const sortedChildIds = [...session.child_minion_ids].sort((a, b) => {
          const sa = sessionMap.get(a)
          const sb = sessionMap.get(b)
          if (!sa || !sb) return 0
          return compareAgents(sortMode, sa, sb, {
            nameOf: s => s.name,
            orderOf: s => s.order,
            idOf: s => s.session_id,
          })
        })
        for (const cid of sortedChildIds) {
          const child = sessionMap.get(cid)
          if (child) walkTree(child, segments)
        }
      }
    }

    const segments = []
    for (const session of topLevel) {
      walkTree(session, segments)
    }

    return segments.length > 0 ? segments : [{ status: 'none', flex: 1 }]
  }

  /**
   * Issue #1828: Cross-project attention summary for the breadcrumb caret badge.
   * Returns [{ projectId, name, reasons }] for every project other than excludeProjectId
   * that has at least one session in a qualifying state (waiting/unread/error), reusing
   * getStatusBarSegments so the qualification logic isn't duplicated.
   */
  function getAttentionSummary(sessionStore, sortMode, excludeProjectId) {
    const summary = []
    for (const project of orderedProjects.value) {
      if (project.project_id === excludeProjectId) continue
      const segments = getStatusBarSegments(project.project_id, sessionStore, sortMode)
      const present = new Set()
      for (const seg of segments) {
        if (seg.status === 'waiting') present.add('waiting')
        if (seg.status === 'error') present.add('error')
        if (seg.unread) present.add('unread')
      }
      if (present.size === 0) continue
      summary.push({
        projectId: project.project_id,
        name: project.name,
        reasons: ATTENTION_REASON_ORDER.filter(r => present.has(r)),
      })
    }
    return summary
  }

  /**
   * Issue #1513: True if any session in this project has unreviewed completion.
   */
  function projectHasUnreviewed(projectId, sessionStore) {
    const project = projects.value.get(projectId)
    if (!project || !project.session_ids?.length) return false
    for (const sid of project.session_ids) {
      if (sessionStore.isUnreviewed(sid)) return true
    }
    return false
  }

  /**
   * Get project by ID
   */
  function getProject(projectId) {
    return projects.value.get(projectId)
  }

  /**
   * Select a project (for Project Overview navigation)
   */
  function selectProject(projectId) {
    currentProjectId.value = projectId
  }

  /**
   * Clear project selection
   */
  function clearProjectSelection() {
    currentProjectId.value = null
  }

  /**
   * Format project path for display (show last 2 segments)
   */
  function formatPath(absolutePath) {
    if (!absolutePath) return ''

    const parts = absolutePath.split(/[/\\]/).filter(p => p)

    if (parts.length === 0) return '/'
    if (parts.length === 1) return `/${parts[0]}`
    if (parts.length === 2) return `/${parts.join('/')}`

    // 3+ folders: show ellipsis + last 2
    return `.../${parts.slice(-2).join('/')}`
  }

  // ========== RETURN ==========
  return {
    // State
    projects,
    currentProjectId,

    // Computed
    currentProject,
    orderedProjects,

    // Actions
    fetchProjects,
    createProject,
    updateProject,
    updateProjectLocal,
    deleteProject,
    toggleExpansion,
    reorderProjects,
    reorderSessionsInProject,
    createKanbanGroup,
    renameKanbanGroup,
    deleteKanbanGroup,
    reorderKanbanGroups,
    moveKanbanGroup,
    canMoveKanbanGroup,
    assignSessionKanbanGroup,
    getProject,
    getStatusBarSegments,
    getAttentionSummary,
    projectHasUnreviewed,
    selectProject,
    clearProjectSelection,
    formatPath
  }
})
