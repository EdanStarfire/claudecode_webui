import { defineStore } from 'pinia'
import { ref, computed, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../utils/api'
import { useUIStore } from './ui'
import { usePollingStore } from './polling'
import { useMessageStore } from './message'
import { useResourceStore } from './resource'
import { useEditHistoryStore } from './editHistory'
import { useQueueStore } from './queue'
import { useTaskStore } from './task'
import { useBackgroundTasksStore } from './backgroundTasks'
import { useDraftStore } from './drafts'
import { useDiffStore } from './diff'
import { useLinksStore } from './links'
import { useMcpStore } from './mcp'
import { pushDebugEvent } from '../composables/useDebugBuffer'

/**
 * Issue #2164: router target for creating a new session seeded from an existing
 * session's configuration (template_id + CONFIG_FIELDS overrides, read on the
 * target page via route.query.seed_session_id).
 */
export function buildSeedSessionRoute(sourceSession) {
  return {
    path: '/settings/session/__new__/general',
    query: {
      project_id: sourceSession.project_id,
      seed_session_id: sourceSession.session_id,
    },
  }
}

/**
 * Session Store - Manages session state and operations
 * Replaces the complex Map+Array dual storage from vanilla JS
 */
export const useSessionStore = defineStore('session', () => {
  // ========== STATE ==========

  // Single source of truth - no more Map + Array duplication!
  const sessions = ref(new Map())

  // Current selection
  const currentSessionId = ref(null)

  // Issue #2520: the per-session message text lives in the shared draft store (stores/drafts.js), also read by the turn panel

  // Attachment cache per session (preserve file attachments when switching)
  const attachmentCache = ref(new Map())

  // Session init data (for info modal)
  const initData = ref(new Map())

  // Archive-scoped session init data (for info modal in archived session views) — kept
  // separate from initData so a live session's current init payload never leaks into a
  // historical archive view (or vice versa).
  const archiveInitData = ref(new Map())

  // Issue #1059: Effective config and template metadata per session
  // Populated by fetchSessionDetails(); null means not yet fetched or legacy session.
  const effectiveConfigBySession = ref(new Map())   // sessionId → effective_config dict | null
  const templateBySession = ref(new Map())          // sessionId → { template_id, name, profile_ids } | null

  // Deleting sessions tracking
  const deletingSessions = ref(new Set())

  // Ghost agents (deleted agents opened for archive browsing, transient)
  const ghostAgents = ref(new Map())

  // Last viewed archive per session (so chip clicks restore archive view)
  const lastViewedArchive = ref(new Map())

  // Issue #1589: Optimistic local "viewed" timestamps to clear the unreviewed
  // (orange) indicator immediately on selection, without waiting for the
  // server's mark_viewed write at the next poll boundary (up to 30s away).
  // Server-side last_viewed_at remains the source of truth across reloads.
  // Kept ONLY for readThroughMs (the turn-panel "since you last looked" boundary); the unread
  // decision itself no longer uses clocks (issue #2488, see localReadUpTo).
  const localViewedAt = ref(new Map()) // sessionId → epoch ms

  // Issue #2488: optimistic local read position, sessionId → { n, base }. `n` = finished-turn
  // count the owner has seen here; `base` = the payload's read_up_to when it was set. The entry
  // only counts while the payload's read_up_to still equals `base` and finished_turn_count >= n:
  // another tab's read (read_up_to rose), Mark unread or a reset (it fell) all change read_up_to,
  // so a stale optimistic value can never mask the server again.
  const localReadUpTo = ref(new Map())
  function setLocalRead(sessionId, n) {
    const s = sessions.value.get(sessionId)
    localReadUpTo.value.set(sessionId, { n, base: Number.isInteger(s?.read_up_to) ? s.read_up_to : 0 })
    localReadUpTo.value = new Map(localReadUpTo.value)
  }
  function clearLocalRead(sessionId) {
    if (!localReadUpTo.value.delete(sessionId)) return
    localReadUpTo.value = new Map(localReadUpTo.value)
  }
  function validLocalN(map, sessionId, s) {
    const entry = map.get(sessionId)
    if (!entry || entry.base !== s.read_up_to || !(s.finished_turn_count >= entry.n)) return 0
    return entry.n
  }
  // A local entry must die as soon as the payload disagrees with it, NOT just be ignored: read_up_to
  // can come back to the entry's base later (read -> Mark unread), which would revive a stale
  // optimistic position and mask the server.
  function pruneLocalRead(sessionId, s) {
    const stale = (entry) => !entry || entry.base !== s.read_up_to || !(s.finished_turn_count >= entry.n)
    if (stale(localReadUpTo.value.get(sessionId))) clearLocalRead(sessionId)
    if (stale(reportedUpTo.get(sessionId))) reportedUpTo.delete(sessionId)
  }

  function effectiveReadUpTo(sessionId) {
    const s = sessions.value.get(sessionId)
    if (!s || !Number.isInteger(s.read_up_to)) return 0
    return Math.max(s.read_up_to, validLocalN(localReadUpTo.value, sessionId, s))
  }

  // Highest N this tab has already POSTed to /viewed (same validity rule as localReadUpTo). Kept
  // apart from the optimistic position: selecting a session sets that to the count immediately,
  // which must not suppress the report that tells the server.
  const reportedUpTo = new Map()

  // Issue #2472: "displayed" = a session the owner is actually looking at (not merely subscribed
  // or "current"). Sources register a getter returning a session id or null; the first non-null
  // wins, and nothing is displayed while the document is hidden. The session route registers
  // itself from composables/useViewedReporting.js; a future turn panel (P11) registers its own
  // source here without the session route being active. See frontend/CLAUDE.md.
  const displayedSources = new Map()
  const displayedSourcesVersion = ref(0)
  const documentVisible = ref(true)
  function registerDisplayedSource(name, getter) {
    displayedSources.set(name, getter)
    displayedSourcesVersion.value++
    return () => {
      if (displayedSources.get(name) === getter) {
        displayedSources.delete(name)
        displayedSourcesVersion.value++
      }
    }
  }
  function setDocumentVisible(visible) {
    documentVisible.value = !!visible
  }
  const displayedSessionId = computed(() => {
    void displayedSourcesVersion.value
    if (!documentVisible.value) return null
    for (const getter of displayedSources.values()) {
      const id = getter()
      if (id) return id
    }
    return null
  })

  // Scroll position preservation across session switches
  // Issue #1748 (stage: offset-model): logical position ({itemIndex, offsetWithinItem}) rather
  // than a raw pixel scrollTop — a pixel offset drifts as more of a virtualized list gets
  // measured, while an item index stays valid regardless of how estimates settle.
  const scrollPositions = ref(new Map())            // sessionId → { itemIndex, offsetWithinItem }

  // Session reset counter (triggers archive re-fetch in AgentOverview)
  const sessionResets = ref(new Map())              // sessionId → reset count
  // Archive change counter (triggers archive re-fetch after erasure)
  const archiveChanges = ref(new Map())             // sessionId → change count

  // Session selection state (prevents concurrent selectSession calls)
  const selectingSession = ref(false)
  let pendingSelectAbort = null  // AbortController for current selection

  // ========== HYDRATION STAGE TRACKING (issue #2035) ==========
  // Per-session visibility into the data-hydration chain inside selectSession(), so a
  // hang or throw in hydrateBackgroundAgents()/loadMessages()/loadResources() surfaces
  // a diagnosable stage + error instead of leaving the input silently disabled forever.
  const hydrationStageBySession = ref(new Map())
  // sessionId -> { stage, error, controller }
  //   stage: 'loading_history' | 'loading_resources' | 'loading_extras'
  //          | 'connecting_poll' | 'ready' | 'error'
  //   error: { stage, message, kind: 'thrown' | 'timeout' } | null
  //   controller: the AbortController that owns this entry (for abort-reset, never read by UI)

  function setHydrationStage(sessionId, controller, stage) {
    if (controller.signal.aborted) return
    hydrationStageBySession.value.set(sessionId, { stage, error: null, controller })
    hydrationStageBySession.value = new Map(hydrationStageBySession.value)
  }

  function setHydrationError(sessionId, controller, stage, error) {
    if (controller.signal.aborted) return
    hydrationStageBySession.value.set(sessionId, {
      stage: 'error',
      error: { stage, message: error?.message || String(error), kind: error?.isHydrationTimeout ? 'timeout' : 'thrown' },
      controller,
    })
    hydrationStageBySession.value = new Map(hydrationStageBySession.value)
  }

  function clearHydrationStageIfOwned(sessionId, controller) {
    const entry = hydrationStageBySession.value.get(sessionId)
    if (entry && entry.controller === controller) {
      hydrationStageBySession.value.delete(sessionId)
      hydrationStageBySession.value = new Map(hydrationStageBySession.value)
    }
  }

  const HYDRATION_STEP_TIMEOUT_MS = 20000

  // Issue #2140: inactivity budget for the history window request (not a whole-call deadline).
  const HISTORY_PAGE_INACTIVITY_TIMEOUT_MS = 30000

  function withTimeout(promise, ms, stageLabel) {
    let timeoutId
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error(`Timed out after ${ms / 1000}s during ${stageLabel}`)
        err.isHydrationTimeout = true
        reject(err)
      }, ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId))
  }

  /**
   * Issue #2035: the shared data-hydration chain, extracted out of both call sites in
   * selectSession() (the ephemeral-informational-view branch and the main auto-start
   * branch) so stage-tracking/timeout/retry logic exists in exactly one place.
   * `includeUsage: false` preserves the ephemeral branch's one real existing behavioral
   * difference — it never calls loadUsage() today.
   * Epic #1990 stage 5b (AC3/UC3): `skipPolling: true` is the ephemeral-no-archives
   * branch's other real difference — a created/terminated ephemeral session with no
   * archive to show has no live stream to poll at all, so it marks the session
   * connection explicitly archived instead of starting a connection that will sit idle
   * forever (an implicit, uninspectable "nothing will ever arrive" turned into an
   * explicit state).
   */
  async function runDataHydrationChain(sessionId, abortController, { includeUsage = true, skipPolling = false } = {}) {
    const snapshotPromises = [] // agents/tasks/background snapshot requests the history index waits for
    const messageStore = await import('./message')
    const msgStore = messageStore.useMessageStore()

    const needsHistoryLoad = !msgStore.messagesBySession.has(sessionId) || msgStore.hasPendingHistoryLoad(sessionId)
    if (needsHistoryLoad) {
      setHydrationStage(sessionId, abortController, 'loading_history')
      // Issue #2140 (builder-review fix): claim the shared history-load controller HERE,
      // unconditionally — not just when retryHydration() happens to call it first. Without
      // this, re-entering this branch for a session whose PREVIOUS load is still in flight
      // (e.g. the user switched away before it finished, then switched back) would reuse
      // the stale, still-live controller instead of aborting it first. Also gives the catch block
      // below the actual signal that matters for "was my attempt the one just pre-empted" — the
      // outer `abortController` here only tracks THIS selection's stage-ownership, not whether a
      // concurrent claimant (a later retry, or polling.js's resync) stole the underlying fetch.
      const historyController = msgStore.claimHydrationLoad(sessionId)
      try {
        pushDebugEvent('session', 'hydration-stage', { sessionId, stage: 'loading_history' })
        // Issue #2030 (stage 1b): the newest turn-snapped window and the background-agents
        // snapshot load in parallel. The window is installed (and painted) the moment it
        // arrives; the snapshot only has to be applied before the live stream connects below
        // (preserving its ordering with live frames) — lanes/signals appear when it lands.
        const agentsPromise = withTimeout(msgStore.hydrateBackgroundAgents(sessionId), HYDRATION_STEP_TIMEOUT_MS, 'loading_history')
        agentsPromise.catch(() => {})  // surfaced by the await below; never an unhandled rejection
        await msgStore.loadMessages(sessionId, null, 0, {
          window: 'tail',
          signal: historyController.signal,
          inactivityMs: HISTORY_PAGE_INACTIVITY_TIMEOUT_MS,
        })
        // The /tasks snapshot is dispatched only AFTER the window response: its event_cursor
        // was read server-side first, so a snapshot requested afterwards includes every task
        // event at or before that cursor; later events arrive live (buffered meanwhile).
        snapshotPromises.push(useTaskStore().hydrate(sessionId))
        await agentsPromise
        snapshotPromises.push(agentsPromise)
        // Issue #2145: seed the Background section from the backend snapshot (never throws;
        // not awaited so it can't delay or reorder the history-load chain).
        snapshotPromises.push(useBackgroundTasksStore().hydrate(sessionId))
      } catch (error) {
        if (abortController.signal.aborted || historyController.signal.aborted) {
          clearHydrationStageIfOwned(sessionId, abortController)
          return false
        }
        setHydrationError(sessionId, abortController, 'loading_history', error)
        return false
      }
    }
    if (abortController.signal.aborted) { clearHydrationStageIfOwned(sessionId, abortController); return false }

    // Issue #2030: connect immediately after the window — resources/links/usage are off the
    // critical path (a slow resources fetch must not hold the input disabled).
    setHydrationStage(sessionId, abortController, 'connecting_poll')
    const wsStore = await import('./polling')
    if (skipPolling) {
      wsStore.usePollingStore().markSessionArchived(sessionId)
    } else {
      await wsStore.usePollingStore().connectSession(sessionId)
    }

    if (abortController.signal.aborted) { clearHydrationStageIfOwned(sessionId, abortController); return false }
    setHydrationStage(sessionId, abortController, 'ready')

    _hydrateSecondaryData(sessionId, { includeUsage })
    if (!skipPolling) {
      // Issue #2030 (stage 2 PR B): the history index follows the window and the snapshots.
      import('../composables/useHistoryBackfill').then(({ scheduleIndexIfIncomplete }) => scheduleIndexIfIncomplete(sessionId, snapshotPromises))
    }
    return true
  }

  /** Issue #2030: non-blocking tail of the hydration chain — failures only log. */
  function _hydrateSecondaryData(sessionId, { includeUsage }) {
    Promise.resolve()
      .then(() => useResourceStore().loadResources(sessionId))
      .catch(error => console.warn(`Failed to load resources for session ${sessionId}:`, error))
    Promise.resolve()
      .then(() => useLinksStore().loadLinks(sessionId))
      .catch(error => console.warn(`Failed to load links for session ${sessionId}:`, error))
    if (includeUsage) {
      import('./usage')
        .then(({ useUsageStore }) => useUsageStore().loadUsage(sessionId))
        .catch(error => console.warn(`Failed to load usage for session ${sessionId}:`, error))
    }
  }

  /**
   * Retry the data-hydration chain after an error. Because runDataHydrationChain()
   * re-checks messagesBySession.has(sessionId) itself, calling it again automatically
   * skips whichever step already succeeded and resumes at the failed one — no separate
   * "resume from stage X" parameter needed.
   *
   * Issue #2140: runDataHydrationChain() itself claims the shared history-load controller
   * (message.js's claimHydrationLoad()) whenever it re-enters the loading_history step, so
   * this function doesn't need its own claim — whether the previous attempt was this same
   * session's stuck initial load, a prior retry, or a concurrent polling.js resync, the
   * claim inside runDataHydrationChain() aborts it before resuming, so exactly one attempt
   * is ever running regardless of which side initiated it.
   */
  async function retryHydration(sessionId) {
    if (pendingSelectAbort) {
      pendingSelectAbort.abort()
    }
    const controller = new AbortController()
    pendingSelectAbort = controller
    try {
      await runDataHydrationChain(sessionId, controller)
    } finally {
      if (pendingSelectAbort === controller) pendingSelectAbort = null
    }
  }

  // ========== COMPUTED ==========

  const currentSession = computed(() =>
    sessions.value.get(currentSessionId.value)
  )

  // Ordered sessions - automatically sorted by order property
  const orderedSessions = computed(() =>
    Array.from(sessions.value.values())
      .sort((a, b) => a.order - b.order)
  )

  // Issue #2488: unread = finished_turn_count > read_up_to (counter vs read position, no clocks;
  // the same rule as the backend's derived `unread`), with the optimistic local read position
  // folded in. Payloads without the counters (not migrated) are never unread.
  // Issue #2472: Suppress only for the DISPLAYED session (visible document), not for the
  // merely "current" one, so Mark unread sticks while the Portfolio is open.
  function isUnreviewed(sessionId) {
    if (sessionId === displayedSessionId.value) return false
    const s = sessions.value.get(sessionId)
    if (!s) return false
    if (s.is_processing) return false
    if (!Number.isInteger(s.finished_turn_count) || !Number.isInteger(s.read_up_to)) return false
    return s.finished_turn_count > effectiveReadUpTo(sessionId)
  }

  // Issue #2488: true once the session has finished at least one turn (what "can mark read /
  // unread" rules need instead of reading last_completion_at).
  function hasFinishedTurn(sessionId) {
    const s = sessions.value.get(sessionId)
    return Number.isInteger(s?.finished_turn_count) && s.finished_turn_count > 0
  }

  // Issue #2460 (Portfolio P11): the read boundary, max(server last_viewed_at, local optimistic
  // timestamp) in epoch ms; 0 when the session was never viewed (or is unknown). The turn panel
  // reads it through this getter, not the raw field.
  function readThroughMs(sessionId) {
    const s = sessions.value.get(sessionId)
    if (!s) return 0
    const serverViewed = s.last_viewed_at ? Date.parse(s.last_viewed_at) : 0
    const localViewed = localViewedAt.value.get(sessionId) || 0
    return Math.max(Number.isFinite(serverViewed) ? serverViewed : 0, localViewed)
  }

  // Sessions filtered by project
  const sessionsInProject = (projectId) => computed(() =>
    orderedSessions.value.filter(s => s.project_id === projectId)
  )

  function getInput(sessionId) {
    return useDraftStore().message(sessionId)
  }
  function setInput(sessionId, value) {
    if (!sessionId) return
    useDraftStore().setMessage(sessionId, value)
  }
  function getAttachments(sessionId) {
    return attachmentCache.value.get(sessionId) || []
  }
  function setAttachments(sessionId, value) {
    if (!sessionId) return
    if (value.length === 0) attachmentCache.value.delete(sessionId)
    else attachmentCache.value.set(sessionId, value)
  }

  // ========== ACTIONS ==========

  /**
   * Fetch all sessions from backend
   */
  async function fetchSessions() {
    try {
      const data = await api.get('/api/sessions')

      // Merge-based update: preserves reactivity and avoids brief empty Map (#702)
      const returnedIds = new Set()
      data.sessions.forEach(session => {
        returnedIds.add(session.session_id)
        const existing = sessions.value.get(session.session_id)
        if (existing) {
          Object.assign(existing, session)
        } else {
          sessions.value.set(session.session_id, session)
        }
      })

      // Remove sessions no longer in backend (disposed minions, deletions)
      for (const id of sessions.value.keys()) {
        if (!returnedIds.has(id)) {
          sessions.value.delete(id)
        }
      }
      useDraftStore().pruneSessions(returnedIds) // issue #2520: no drafts for sessions that no longer exist

      // Trigger reactivity
      sessions.value = new Map(sessions.value)

      // Issue #1402: Seed effectiveConfigBySession from list response so badges
      // render on unvisited chips without requiring a session selection first.
      for (const s of data.sessions || []) {
        if (s.effective_config) {
          effectiveConfigBySession.value.set(s.session_id, s.effective_config)
        }
      }

      console.log(`Loaded ${sessions.value.size} sessions`)
      return data.sessions
    } catch (error) {
      console.error('Failed to fetch sessions:', error)
      throw error
    }
  }

  /**
   * Issue #1059: Fetch full session details including effective_config and template.
   * Populates effectiveConfigBySession and templateBySession for template-linked sessions.
   */
  async function fetchSessionDetails(sessionId) {
    try {
      const data = await api.get(`/api/sessions/${sessionId}`)
      if (data.session) {
        const existing = sessions.value.get(sessionId)
        if (existing) {
          Object.assign(existing, data.session)
        } else {
          sessions.value.set(sessionId, data.session)
        }
      }
      effectiveConfigBySession.value.set(sessionId, data.effective_config || null)
      templateBySession.value.set(sessionId, data.template || null)
      return data
    } catch (error) {
      console.error(`Failed to fetch session details for ${sessionId}:`, error)
      return null
    }
  }

  /**
   * Create a new session
   */
  async function createSession(projectId, formData) {
    try {
      const response = await api.post('/api/sessions', {
        project_id: projectId,
        ...formData
      })

      const sessionId = response.session_id

      // Fetch the full session details
      const data = await api.get(`/api/sessions/${sessionId}`)

      // Extract session from response (API returns {session: {...}, sdk: {...}, storage: {...}})
      const session = data.session

      // Add to sessions map
      sessions.value.set(sessionId, session)

      // Trigger reactivity
      sessions.value = new Map(sessions.value)

      console.log(`Created session ${sessionId}`)
      return session
    } catch (error) {
      console.error('Failed to create session:', error)
      throw error
    }
  }

  /**
   * Select a session (navigate to it)
   * Now with abort mechanism to prevent concurrent selections
   */
  async function selectSession(sessionId) {
    const leavingSessionId = currentSessionId.value
    const wasAlreadyCurrent = leavingSessionId === sessionId
    const uiStore = useUIStore()

    // Issue #1977: a deep-link failure banner is scoped to the session it failed for.
    // Switching to a different session makes it stale — clear it here rather than
    // leaving a banner referencing a session the user is no longer trying to view.
    if (uiStore.deepLinkFailure && uiStore.deepLinkFailure.sessionId !== sessionId) {
      uiStore.clearDeepLinkFailure()
    }

    // Commit synchronously so chip highlight and content area update on the same tick.
    currentSessionId.value = sessionId

    // Issue #1589: Optimistic local mark — clears unreviewed indicator
    // immediately on selection. Server is told via reportViewed() (see useViewedReporting).
    localViewedAt.value.set(sessionId, Date.now())
    localViewedAt.value = new Map(localViewedAt.value) // trigger reactivity
    const selected = sessions.value.get(sessionId)
    if (Number.isInteger(selected?.finished_turn_count)) setLocalRead(sessionId, selected.finished_turn_count)

    if (wasAlreadyCurrent && !selectingSession.value) {
      return
    }

    // Abort any pending selection
    if (pendingSelectAbort) {
      console.log(`Aborting pending selection to switch to ${sessionId}`)
      pendingSelectAbort.abort()
      pendingSelectAbort = null
    }

    // Create new abort controller for this selection
    const abortController = new AbortController()
    pendingSelectAbort = abortController

    // Issue #2035: a fresh selection attempt must not keep showing a stale
    // hydration-error/loading entry from a previous attempt (e.g. across a
    // reset/restart that re-selects the same sessionId) — without this, the old
    // banner (and its Retry button) would linger through the auto-start wait below,
    // and clicking Retry on it would abort this brand-new selection out from under it.
    hydrationStageBySession.value.delete(sessionId)
    hydrationStageBySession.value = new Map(hydrationStageBySession.value)

    // Set mutex flag
    selectingSession.value = true

    // Suppress auto-show of right panel while loading existing session data (#521)
    uiStore.setSuppressAutoShow(true)

    try {
      // Check if aborted before continuing
      if (abortController.signal.aborted) {
        console.log(`Selection of ${sessionId} aborted early`)
        return
      }

      // Get the session to check its state
      let session = sessions.value.get(sessionId)

      // If session not in store (e.g., deeplink), fetch it first
      if (!session) {
        try {
          const data = await api.get(`/api/sessions/${sessionId}`)

          // Check abort after await
          if (abortController.signal.aborted) {
            console.log(`Selection of ${sessionId} aborted after fetch`)
            return
          }

          session = data.session
          sessions.value.set(sessionId, session)
          // Trigger reactivity
          sessions.value = new Map(sessions.value)
          console.log(`Fetched session ${sessionId} for deeplink`)
          // Issue #1977: a prior deep-link failure for this session is now resolved
          uiStore.clearDeepLinkFailure()
        } catch (error) {
          console.error(`Failed to fetch session ${sessionId}:`, error)
          // Issue #1977: classify so the UI can distinguish "this session was actually
          // deleted" (404, no retry) from a transient failure (network/5xx, retried by
          // polling.js's reconnect hook) instead of only logging to the console.
          uiStore.setDeepLinkFailure({
            sessionId,
            kind: error.status === 404 ? 'not-found' : 'transient',
            message: error.data?.detail || error.message || 'Failed to load session',
          })
          // Can't proceed without session data
          return
        }
      }

      // MCP status is only fetched for displayed sessions (polling.js skips others), so a
      // session that went active while not current needs its fetch on selection.
      if (session?.state === 'active') {
        useMcpStore().fetchMcpStatus(sessionId)
      }

      // Lazy-fetch effective config for template-linked sessions (#1248)
      // Old template-linked sessions have session.config = {} because the #1230
      // migration intentionally drops flat fields. The Proxy tab and isolation
      // badges read fields from session.config, so without the resolved effective
      // config they would never appear.
      if (session && session.template_id && !effectiveConfigBySession.value.has(sessionId)) {
        fetchSessionDetails(sessionId).catch(err => {
          console.warn(`Effective config fetch failed for ${sessionId}:`, err)
        })
      }

      // Ephemeral sessions (managed by schedules) should never be auto-started by the UI.
      // Redirect to the latest archive if one exists, or show an informational view.
      if (session && session.is_ephemeral &&
          (session.state === 'created' || session.state === 'terminated')) {
        // Resolve project_id for the archive API (issue #2723: a system session writes no archive)
        const projectId = session.system_kind ? null : session.project_id
        if (projectId) {
          try {
            const archiveData = await api.get(`/api/projects/${projectId}/archives/${sessionId}`)

            // Check abort after await
            if (abortController.signal.aborted) return

            const archives = archiveData.archives || []
            if (archives.length > 0) {
              // Navigate to the latest archive
              const latest = archives[archives.length - 1]
              const router = useRouter()
              router.push(`/session/${sessionId}/archive/${latest.archive_id}`)
              return
            }
          } catch (error) {
            console.warn(`Failed to fetch archives for ephemeral session ${sessionId}:`, error)
          }
        }

        // No archives (or no project_id / fetch failed): show informational view
        // Set currentSessionId but skip auto-start entirely
        const ephemeralHydrated = await runDataHydrationChain(sessionId, abortController, { includeUsage: false, skipPolling: true })

        if (ephemeralHydrated) {
          console.log(`Selected ephemeral session ${sessionId} (no auto-start)`)
        }
        return
      }

      // Auto-start sessions in created or terminated states
      if (session && (session.state === 'created' || session.state === 'terminated')) {
        try {
          await startSession(sessionId)

          // Check abort after start
          if (abortController.signal.aborted) {
            console.log(`Selection of ${sessionId} aborted after start`)
            return
          }

          console.log(`Auto-started session ${sessionId} (was in ${session.state} state)`)

          // Wait for session to start before connecting polling
          // Poll for state change with timeout to avoid race condition
          // SDK can take 20-30 seconds to start, so wait up to 60 seconds
          const maxWaitMs = 60000
          const pollIntervalMs = 200
          const logIntervalMs = 5000
          let elapsedMs = 0
          let lastLogMs = 0

          while (elapsedMs < maxWaitMs) {
            // Check abort in polling loop
            if (abortController.signal.aborted) {
              console.log(`Selection of ${sessionId} aborted during state wait`)
              return
            }

            const currentSession = sessions.value.get(sessionId)
            // Only proceed when session is fully active (not just 'starting')
            // The 'starting' state means backend accepted the request, but SDK/polling not ready yet
            if (currentSession && currentSession.state === 'active') {
              console.log(`Session ${sessionId} is now active after ${elapsedMs}ms`)
              break
            }

            // Issue #517: Break early if session enters error state (startup failure)
            // No point waiting 60s when the session has already failed
            if (currentSession && currentSession.state === 'error') {
              console.log(`Session ${sessionId} entered error state after ${elapsedMs}ms, stopping wait`)
              break
            }

            // Log progress every 5 seconds
            if (elapsedMs - lastLogMs >= logIntervalMs) {
              const currentState = sessions.value.get(sessionId)?.state || 'unknown'
              console.log(`Waiting for session ${sessionId} to become active (current: ${currentState}, ${elapsedMs / 1000}s elapsed)`)
              lastLogMs = elapsedMs
            }

            await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
            elapsedMs += pollIntervalMs
          }

          // If still not active after timeout, log warning but continue
          // (polling retry logic will handle eventual connection)
          const finalSession = sessions.value.get(sessionId)
          if (finalSession && finalSession.state !== 'active') {
            console.warn(`Session ${sessionId} did not become active within ${maxWaitMs / 1000}s (state: ${finalSession.state}), continuing anyway`)
          }
        } catch (error) {
          console.error(`Failed to auto-start session ${sessionId}:`, error)
          // Continue with selection even if start fails
        }
      }

      // Final abort check before expensive operations
      if (abortController.signal.aborted) {
        console.log(`Selection of ${sessionId} aborted before message load`)
        return
      }

      // Load messages, resources, links/usage, and connect polling for this session —
      // only the steps not already satisfied are re-run (e.g. on switch-back, the
      // preserved polling cursor replays any missed events instead of a full reload).
      const hydrated = await runDataHydrationChain(sessionId, abortController)

      // Final check - only log success if it actually completed (not aborted, not errored)
      if (hydrated) {
        console.log(`Selected session ${sessionId}`)
      }
    } finally {
      // Clear mutex and pending abort if this is still the current operation
      if (pendingSelectAbort === abortController) {
        pendingSelectAbort = null
      }
      selectingSession.value = false

      // Clear suppression after Vue processes reactive updates from loaded data (#521)
      nextTick(() => uiStore.setSuppressAutoShow(false))
    }
  }

  /**
   * Update session data (called from polling updates)
   * If session doesn't exist, add it (for newly created sessions)
   */
  function updateSession(sessionId, updates) {
    const session = sessions.value.get(sessionId)
    if (session) {
      // Update existing session
      Object.assign(session, updates)
      pruneLocalRead(sessionId, session)
    } else {
      // Add new session (e.g., from state_change broadcast after creation)
      sessions.value.set(sessionId, updates)
      console.log(`Added new session ${sessionId} via polling update`)
    }

    // Trigger reactivity
    sessions.value = new Map(sessions.value)
  }

  /**
   * Delete a session (handles cascading deletes for child sessions)
   */
  // Issue #1986: shared per-deleted-id cleanup, extracted so both the local delete flow
  // (deleteSession() below) and the cross-tab session_deleted poll handler use one code
  // path. Preserves the exact original ordering. Returns whether the currently-open
  // session in this tab was among the removed IDs.
  async function removeSessionsFromStores(deletedIds) {
    // Remove all deleted sessions from maps
    for (const deletedId of deletedIds) {
      sessions.value.delete(deletedId)
      localReadUpTo.value.delete(deletedId)
      reportedUpTo.delete(deletedId)
      useDraftStore().removeSession(deletedId)
      attachmentCache.value.delete(deletedId)
      initData.value.delete(deletedId)
      archiveInitData.value.delete(deletedId)
      scrollPositions.value.delete(deletedId)
      hydrationStageBySession.value.delete(deletedId)
    }
    hydrationStageBySession.value = new Map(hydrationStageBySession.value)

    // Issue #1974: stop the poll loop for the deleted session(s) if one is currently
    // displayed in this tab — a still-in-flight response landing afterward could
    // otherwise resurrect per-session state the cleanup below tears down. Moved ahead of
    // the Issue #2065 AC6 store-clearing block below (review finding): that block's own
    // run of awaited dynamic imports widened the same window this comment already
    // describes, so the disconnect now happens before any of it rather than after.
    const pollingStore = usePollingStore()
    if (deletedIds.includes(currentSessionId.value)) {
      await pollingStore.disconnectSession()
    }

    // Issue #2065 AC6: clear every per-session store session_reset already clears, plus
    // queue/task/diff — previously left populated indefinitely (a real memory leak, and a
    // stale-data risk if a session id were ever reused).
    const messageStore = useMessageStore()
    const resourceStore = useResourceStore()
    const editHistoryStore = useEditHistoryStore()
    const queueStore = useQueueStore()
    const taskStore = useTaskStore()
    const diffStore = useDiffStore()
    for (const deletedId of deletedIds) {
      messageStore.clearMessages(deletedId)
      resourceStore.clearResources(deletedId)
      editHistoryStore.clearHistory(deletedId)
      queueStore.removeSessionQueue(deletedId)
      taskStore.clearTasks(deletedId)
      diffStore.clearDiff(deletedId)
    }

    // Issue #1530: Clear links for deleted sessions
    const linksStore = useLinksStore()
    for (const deletedId of deletedIds) {
      linksStore.clearLinks(deletedId)
    }

    // Issue #1974: tear down the polling store's per-session state (cursor, heartbeat,
    // heal-in-flight mutex, frozen-time snapshot) for deleted sessions. Issue #2160 AC6:
    // resetSessionCursor() (not a dedicated cleanupSessionPollingState()) — both were
    // identical one-line evictSubscription(sessionId) wrappers, consolidated into one export.
    for (const deletedId of deletedIds) {
      pollingStore.resetSessionCursor(deletedId)
    }

    // Trigger reactivity
    sessions.value = new Map(sessions.value)

    // If deleted current session (or it was a cascaded child), clear selection
    const wasCurrentSessionRemoved = deletedIds.includes(currentSessionId.value)

    // Issue #2065 AC6 (review finding): only clear the rate-limit display if the removed
    // session was the one currently shown. session_reset's equivalent call is unconditional,
    // but that's only safe there because a reset is always triggered while viewing that exact
    // session; a deleted session can be a background one, and blindly nulling the global
    // rateLimits ref would wipe the display for whatever session the user IS currently viewing.
    if (wasCurrentSessionRemoved) {
      useUIStore().setRateLimits(null)
      currentSessionId.value = null
      // Navigation is handled by the caller
    }

    return wasCurrentSessionRemoved
  }

  async function deleteSession(sessionId) {
    deletingSessions.value.add(sessionId)

    try {
      // Issue #1974: stop this session's poll loop *before* the server-side delete, if
      // it's the one currently displayed — mirrors the disconnect-before-mutate pattern
      // already used by handleMarkUnread()/handleRestart() in SessionManageModal.vue
      // (that component's own confirmDeleteSession() was the one caller that hadn't been
      // doing this). Without it, the poll loop for the just-deleted session can keep
      // running past the delete, and a still-in-flight response landing afterward can
      // resurrect the per-session polling state the cleanup below is about to tear down.
      if (currentSessionId.value === sessionId) {
        const pollingStore = usePollingStore()
        await pollingStore.disconnectSession()
      }

      const response = await api.delete(`/api/sessions/${sessionId}`)

      // Get list of all deleted session IDs (includes cascaded children)
      const deletedIds = response.deleted_session_ids || [sessionId]

      await removeSessionsFromStores(deletedIds)

      console.log(`Deleted ${deletedIds.length} session(s): ${deletedIds.join(', ')}`)
      return deletedIds
    } catch (error) {
      console.error('Failed to delete session:', error)
      throw error
    } finally {
      deletingSessions.value.delete(sessionId)
    }
  }

  /**
   * Generic session update via PATCH endpoint
   * @param {string} sessionId - Session ID
   * @param {Object} updates - Fields to update (name, model, etc.)
   */
  async function patchSession(sessionId, updates) {
    try {
      // Issue #2103: the handle and channel policies are runtime-managed (own endpoints, live
      // edits). A whole-config save must omit them so a stale local copy never overwrites them;
      // the backend keeps the stored values for omitted keys.
      let body = updates
      if (updates?.config && ('relay_handle' in updates.config || 'relay_channel_policies' in updates.config)) {
        const { relay_handle: _h, relay_channel_policies: _p, ...config } = updates.config
        body = { ...updates, config }
      }
      const response = await api.patch(`/api/sessions/${sessionId}`, body)
      // Merge only the fields actually requested, preferring the server-confirmed value for
      // each — this avoids clobbering unrelated live fields (e.g. is_processing) with a
      // response snapshot, and preserves the fallback-to-request behavior for callers that
      // pass fields the backend doesn't recognize/persist (e.g. context stat updates).
      const confirmed = response?.session ?? {}
      const merged = {}
      for (const key of Object.keys(updates)) {
        merged[key] = key in confirmed ? confirmed[key] : updates[key]
      }
      // Issue #2333: the backend recomputes restart-required reasons on every config save
      if (Array.isArray(confirmed.restart_required)) merged.restart_required = confirmed.restart_required
      updateSession(sessionId, merged)
      console.log(`Updated session ${sessionId}:`, updates)
    } catch (error) {
      console.error('Failed to update session:', error)
      throw error
    }
  }

  /**
   * Set permission mode for session
   * Also syncs to initData for UI consistency
   */
  async function setPermissionMode(sessionId, mode) {
    try {
      await api.post(`/api/sessions/${sessionId}/permission-mode`, { mode })
      updateSession(sessionId, { current_permission_mode: mode })

      // Sync to initData so SessionInfoModal shows updated mode
      const storedInitData = initData.value.get(sessionId)
      if (storedInitData) {
        storedInitData.permissionMode = mode
        initData.value.set(sessionId, storedInitData)
      }

      console.log(`Set permission mode for session ${sessionId} to ${mode}`)
    } catch (error) {
      console.error('Failed to set permission mode:', error)
      throw error
    }
  }

  /**
   * Set model for session (live switch, no restart required)
   * Also syncs to initData for UI consistency
   */
  async function setModel(sessionId, model) {
    try {
      await api.post(`/api/sessions/${sessionId}/model`, { model })
      updateSession(sessionId, { current_model: model })

      // Sync to initData so SessionInfoModal shows updated model
      const storedInitData = initData.value.get(sessionId)
      if (storedInitData) {
        storedInitData.model = model
        initData.value.set(sessionId, storedInitData)
      }

      console.log(`Set model for session ${sessionId} to ${model}`)
    } catch (error) {
      console.error('Failed to set model:', error)
      throw error
    }
  }

  /**
   * Switch a provider-routed session's catalog model (issue #2333). Applies live on an active
   * session; otherwise the backend persists it and reports why a restart is needed. Throws on
   * failure (the backend leaves the session config untouched). Mirrors setModel's display sync.
   * Returns {model, applied, restart_required}.
   */
  async function setProviderModel(sessionId, catalogId, modelId) {
    const result = await api.post(`/api/sessions/${sessionId}/provider-model`, {
      provider_catalog_id: catalogId,
      provider_model_id: modelId,
    })
    const session = sessions.value.get(sessionId)
    const updates = {
      config: {
        ...(session?.config || {}),
        provider_catalog_id: catalogId,
        provider_model_id: modelId,
      },
      restart_required: result.restart_required ?? [],
    }
    if (result.applied) updates.current_model = result.model
    updateSession(sessionId, updates)

    if (result.applied) {
      const storedInitData = initData.value.get(sessionId)
      if (storedInitData) {
        storedInitData.model = result.model
        initData.value.set(sessionId, storedInitData)
      }
    }
    return result
  }

  /**
   * Register a new working directory on an active session, live (issue #1675).
   * Also syncs to the session map and initData so SessionInfoModal reflects the
   * change without a full refetch.
   */
  async function addDirectory(sessionId, directory) {
    try {
      const result = await api.post(`/api/sessions/${sessionId}/add-directory`, { directory })
      const resolvedDirectory = result.directory || directory

      const session = sessions.value.get(sessionId)
      const existingDirs = session?.config?.additional_directories || []
      if (!existingDirs.includes(resolvedDirectory)) {
        updateSession(sessionId, {
          config: { ...(session?.config || {}), additional_directories: [...existingDirs, resolvedDirectory] }
        })
      }

      const storedInitData = initData.value.get(sessionId)
      if (storedInitData) {
        const initDirs = storedInitData.additional_directories || []
        if (!initDirs.includes(resolvedDirectory)) {
          storedInitData.additional_directories = [...initDirs, resolvedDirectory]
          initData.value.set(sessionId, storedInitData)
        }
      }

      console.log(`Added directory for session ${sessionId}: ${resolvedDirectory}`)
      return resolvedDirectory
    } catch (error) {
      console.error('Failed to add directory:', error)
      throw error
    }
  }

  /**
   * Start a session
   */
  async function startSession(sessionId) {
    try {
      await api.post(`/api/sessions/${sessionId}/start`)
      console.log(`Started session ${sessionId}`)
    } catch (error) {
      console.error('Failed to start session:', error)
      throw error
    }
  }

  /**
   * Restart a session (POST /restart) and, when it is the currently selected one,
   * force the poll connection to re-establish (issue #2441: extracted from
   * SessionManageModal). Returns the raw response; the caller reports
   * `success === false` itself. Throws on request failure.
   */
  async function restartSession(sessionId) {
    const wasCurrent = currentSessionId.value === sessionId
    const response = await api.post(`/api/sessions/${sessionId}/restart`)

    if (response.success && wasCurrent) {
      const pollingStore = usePollingStore()
      // Disconnect to force reconnection (await so the old connection is fully closed)
      await pollingStore.disconnectSession()
      pollingStore.resetSessionCursor(sessionId)

      // Clear current session to force selectSession to re-run (bypass early return)
      // This is CRITICAL - without it, selectSession() returns early and doesn't reconnect
      currentSessionId.value = null

      // Reconnect (fire-and-forget — connectSession is an infinite poll loop,
      // awaiting selectSession would hang the caller forever)
      selectSession(sessionId)
    }
    return response
  }

  /**
   * Reset a session (clears the conversation and restarts it). Returns the raw
   * response; throws on request failure. Reconnects polling when the session is
   * the current one.
   */
  async function resetSession(sessionId) {
    const wasCurrent = currentSessionId.value === sessionId
    const response = await api.post(`/api/sessions/${sessionId}/reset`)

    if (response.success && wasCurrent) {
      const pollingStore = usePollingStore()
      // Disconnect to force reconnection (await so the old connection is fully closed)
      await pollingStore.disconnectSession()
      pollingStore.resetSessionCursor(sessionId)

      // Clear current session to force selectSession to re-run (bypass early return)
      currentSessionId.value = null

      // Reconnect (fire-and-forget — connectSession is an infinite poll loop,
      // awaiting selectSession would hang the caller forever)
      selectSession(sessionId)
    }
    return response
  }

  /**
   * Terminate a session
   */
  async function terminateSession(sessionId) {
    try {
      await api.post(`/api/sessions/${sessionId}/terminate`)
      console.log(`Terminated session ${sessionId}`)
    } catch (error) {
      console.error('Failed to terminate session:', error)
      throw error
    }
  }

  /**
   * Get session by ID
   */
  function getSession(sessionId) {
    return sessions.value.get(sessionId)
  }

  /**
   * Issue #2512 / #2540: effective archive_on_reset_delete of a session (default on). Template-linked sessions
   * carry a resolved effective_config; others use their own config. true / false, or null when the session is
   * not known to the store (unknown).
   */
  function archiveOnResetDelete(sessionId) {
    const eff = effectiveConfigBySession.value.get(sessionId)
    const session = sessions.value.get(sessionId)
    if (!eff && !session) return null
    return (eff ? eff.archive_on_reset_delete : session?.config?.archive_on_reset_delete) !== false
  }

  /**
   * Store session init data (from init message)
   * Also syncs permission mode to session state for UI consistency
   */
  function storeInitData(sessionId, data) {
    initData.value.set(sessionId, data)

    // Sync permission mode from init data to session state
    if (data.permissionMode) {
      updateSession(sessionId, { current_permission_mode: data.permissionMode })
    }
  }

  /**
   * Store init data for an archived session view. Does NOT sync permission mode
   * (storeInitData does) since archived data must never mutate live session state.
   */
  function storeArchiveInitData(sessionId, data) {
    archiveInitData.value.set(sessionId, data)
  }

  function clearArchiveInitData(sessionId) {
    archiveInitData.value.delete(sessionId)
  }

  // ========== SCROLL POSITION ACTIONS ==========

  function saveScrollPosition(sessionId, position) {
    if (!sessionId || typeof position?.itemIndex !== 'number') return
    scrollPositions.value.set(sessionId, position)
  }

  // ========== SESSION RESET TRACKING ==========

  function recordSessionReset(sessionId) {
    const current = sessionResets.value.get(sessionId) || 0
    sessionResets.value.set(sessionId, current + 1)
    scrollPositions.value.delete(sessionId)
  }

  // ========== HISTORY & ARCHIVE ACTIONS ==========

  async function eraseHistory(sessionId) {
    const response = await api.delete(`/api/sessions/${sessionId}/history`)
    return response
  }

  async function eraseArchives(sessionId) {
    const response = await api.delete(`/api/sessions/${sessionId}/archives`)
    // Bump archive change counter so AgentOverview re-fetches
    const current = archiveChanges.value.get(sessionId) || 0
    archiveChanges.value.set(sessionId, current + 1)
    return response
  }

  async function checkHistoryArchivesStatus(sessionId) {
    return await api.get(`/api/sessions/${sessionId}/history-archives-status`)
  }

  /**
   * Export a recording session's raw log as a named test fixture (issue #1998).
   * On coverage-check failure the backend returns HTTP 200 with
   * {success: false, missing_markers: [...]} — not a thrown error — so the caller
   * can render the failure panel inline the same way as the success panel.
   */
  async function exportFixture(sessionId, name) {
    return await api.post(`/api/sessions/${sessionId}/export-fixture`, { name })
  }

  function clearSessionSelection() {
    currentSessionId.value = null
  }

  /**
   * Issue #2472/#2488: tell the server the owner is displaying this session, with the number of
   * finished turns the browser has (`{turn: N}`; the server raises read_up_to to min(N, count) and
   * never lowers it). The ONLY writer of the read position besides mark-read; poll subscriptions
   * never mark viewed. Skips the call when the loaded session is already read through N.
   */
  async function reportViewed(sessionId) {
    const s = sessions.value.get(sessionId)
    if (!s) return
    const n = s.finished_turn_count
    if (!Number.isInteger(n) || !Number.isInteger(s.read_up_to)) return
    if (n <= Math.max(s.read_up_to, validLocalN(reportedUpTo, sessionId, s))) return
    reportedUpTo.set(sessionId, { n, base: s.read_up_to })
    setLocalRead(sessionId, n)
    localViewedAt.value.set(sessionId, Date.now())
    localViewedAt.value = new Map(localViewedAt.value)
    try {
      await api.post(`/api/sessions/${sessionId}/viewed`, { turn: n })
    } catch (error) {
      // Best effort: the local position stays; the next trigger retries.
      reportedUpTo.delete(sessionId)
      console.debug('reportViewed failed', sessionId, error)
    }
  }

  /**
   * Restore the unread indicator for a session (issue #1597, #2488).
   * Synchronously drops the local optimistic position and patches the payload's read_up_to to
   * count - 1 (what the server will write) BEFORE the API call, so isUnreviewed() re-evaluates
   * immediately; both are rolled back if the call fails.
   */
  async function markUnread(sessionId) {
    const previousLocalViewed = localViewedAt.value.get(sessionId)
    const previousLocalRead = localReadUpTo.value.get(sessionId)
    const s = sessions.value.get(sessionId)
    const previousReadUpTo = s?.read_up_to
    localViewedAt.value.delete(sessionId)
    localViewedAt.value = new Map(localViewedAt.value) // trigger Vue reactivity
    clearLocalRead(sessionId)
    const patch = (value) => {
      if (!s || !Number.isInteger(s.finished_turn_count)) return
      s.read_up_to = value
      sessions.value = new Map(sessions.value)
    }
    if (s && Number.isInteger(s.finished_turn_count) && s.finished_turn_count > 0) {
      patch(Math.max(0, s.finished_turn_count - 1))
    }

    try {
      await api.post(`/api/sessions/${sessionId}/mark-unread`)
    } catch (error) {
      if (previousLocalViewed !== undefined) {
        localViewedAt.value.set(sessionId, previousLocalViewed)
        localViewedAt.value = new Map(localViewedAt.value)
      }
      if (previousLocalRead) {
        localReadUpTo.value.set(sessionId, previousLocalRead)
        localReadUpTo.value = new Map(localReadUpTo.value)
      }
      if (previousReadUpTo !== undefined) patch(previousReadUpTo)
      throw error
    }
    // The server's metadata broadcast confirms read_up_to / last_viewed_at in the sessions Map.
  }

  /**
   * Mark a session as read (issue #1646, #2488): optimistic local read position = count, rolled
   * back on failure.
   */
  async function markRead(sessionId) {
    const previousLocalViewed = localViewedAt.value.get(sessionId)
    const previousLocalRead = localReadUpTo.value.get(sessionId)
    localViewedAt.value.set(sessionId, Date.now())
    localViewedAt.value = new Map(localViewedAt.value) // trigger Vue reactivity
    const s = sessions.value.get(sessionId)
    if (Number.isInteger(s?.finished_turn_count)) setLocalRead(sessionId, s.finished_turn_count)

    try {
      await api.post(`/api/sessions/${sessionId}/mark-read`)
    } catch (error) {
      if (previousLocalViewed === undefined) {
        localViewedAt.value.delete(sessionId)
      } else {
        localViewedAt.value.set(sessionId, previousLocalViewed)
      }
      localViewedAt.value = new Map(localViewedAt.value)
      if (previousLocalRead) {
        localReadUpTo.value.set(sessionId, previousLocalRead)
        localReadUpTo.value = new Map(localReadUpTo.value)
      } else {
        clearLocalRead(sessionId)
      }
      throw error
    }
  }

  // ========== GHOST AGENT ACTIONS ==========

  function addGhostAgent(agentId, agentData) {
    ghostAgents.value.set(agentId, agentData)
  }

  function removeGhostAgent(agentId) {
    ghostAgents.value.delete(agentId)
  }

  // ========== RETURN ==========
  return {
    // State
    sessions,
    currentSessionId,
    attachmentCache,
    initData,
    archiveInitData,
    deletingSessions,
    ghostAgents,
    lastViewedArchive,
    localViewedAt,
    localReadUpTo,
    scrollPositions,
    sessionResets,
    archiveChanges,
    effectiveConfigBySession,
    templateBySession,
    hydrationStageBySession,

    // Computed
    currentSession,
    orderedSessions,
    sessionsInProject,
    getInput,
    setInput,
    getAttachments,
    setAttachments,
    isUnreviewed,
    hasFinishedTurn,
    readThroughMs,
    displayedSessionId,
    registerDisplayedSource,
    setDocumentVisible,
    reportViewed,

    // Actions
    fetchSessions,
    fetchSessionDetails,
    createSession,
    selectSession,
    updateSession,
    deleteSession,
    removeSessionsFromStores,
    patchSession,
    setPermissionMode,
    setModel,
    setProviderModel,
    addDirectory,
    startSession,
    restartSession,
    resetSession,
    terminateSession,
    getSession,
    archiveOnResetDelete,
    storeInitData,
    storeArchiveInitData,
    clearArchiveInitData,
    eraseHistory,
    eraseArchives,
    exportFixture,
    checkHistoryArchivesStatus,
    addGhostAgent,
    removeGhostAgent,
    saveScrollPosition,
    recordSessionReset,
    clearSessionSelection,
    markUnread,
    markRead,
    retryHydration
  }
})
