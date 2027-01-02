import { describe, it, expect, vi, beforeAll } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import {
  listRawFixtureNames,
  loadRawFixture,
  normalizeForComparison,
  hasGeneratedFixture,
} from './helpers/fixtureEquivalence'

// Issue #1999 (US1, AC1/AC2): feeds each recorded raw fixture (backend/tests/fixtures/raw/)
// through the live event path and the REST reload path, and fails if messagesBySession/
// toolCallsBySession diverge — catches a message-pipeline regression (e.g. #1962, #1951)
// before merge. Also covers T1 (issue #1998 follow-up): every raw fixture under
// backend/tests/fixtures/raw/ — not just the one real, owner-only-regenerable primary
// capture — is discovered dynamically and run through this same check.
//
// Deliberately does NOT route through mock_sdk.py's raw-layer replay: it replays
// raw_log.jsonl's queue_event stream directly into polling.js's real poll loop (so
// dispatchEvent() — an internal, unexported closure — still runs via its only
// real entry point, the session poll loop), and separately drives message.js's
// loadMessages() against rest_history.json. See PLAN_1999's Risks section for why this
// diverges from a hint left in #1998's mock_sdk.py docstrings.

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  patch: vi.fn(),
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn().mockReturnValue(null) }))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))

// The first import of the message store transforms its whole module graph (seconds when cold);
// do it once here so no test's 5 s timeout pays for it.
beforeAll(async () => { await import('@/stores/message') }, 60000)

function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

// Serves the entire recorded queue_event stream, for `sessionId` alone, as the ONE
// subscribed session's batch in a single multiplexed poll response (epic #1990 stage
// 5c: the wire shape is now {ui, sessions}, not a bare {events, next_cursor}) to the
// first fetch() call, then hangs (abort-aware, like the real long-poll's idle wait)
// for every call after — every call after the first parks harmlessly until
// disconnectSession() aborts it.
function singleBatchFetchMock(sessionId, events) {
  let served = false
  return vi.spyOn(global, 'fetch').mockImplementation((_url, opts) => {
    if (!served) {
      served = true
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          ui: { events: [], next_cursor: 0 },
          sessions: { [sessionId]: { events, next_cursor: events.length } },
        }),
      })
    }
    return new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
      })
    })
  })
}

async function replayLivePath(fixture) {
  setActivePinia(createPinia())
  const { useSessionStore } = await import('@/stores/session')
  const { useMessageStore } = await import('@/stores/message')
  const { usePollingStore } = await import('@/stores/polling')

  const sessionStore = useSessionStore()
  const messageStore = useMessageStore()
  const pollingStore = usePollingStore()

  // Epic #1990 stage 5c: dispatchEvent()'s session-stream guard is now a subscription-
  // set membership check (polling.js's own, independent of session.js) — connectSession()
  // below subscribes fixture.sessionId regardless of this. Still set to mirror how the
  // real app keeps them in sync via selectSession(), since other pipeline code
  // (SESSION_EVENT_HANDLERS) reads sessionStore state too.
  sessionStore.currentSessionId = fixture.sessionId

  apiMock.get.mockImplementation((url) => {
    if (String(url).includes('/cursor')) return Promise.resolve({ cursor: 0 })
    return Promise.resolve({})
  })
  const fetchMock = singleBatchFetchMock(fixture.sessionId, fixture.queueEvents)

  await pollingStore.connectSession(fixture.sessionId)
  await flush()
  await flush()
  await pollingStore.disconnectSession()
  fetchMock.mockRestore()

  return {
    messages: messageStore.messagesBySession.get(fixture.sessionId) || [],
    toolCalls: messageStore.toolCallsBySession.get(fixture.sessionId) || [],
    taskLegs: messageStore.allTaskLegEntriesForSession(fixture.sessionId),
    streamingPreview: messageStore.streamingPreviewBySession.get(fixture.sessionId) || null,
  }
}

// Issue #2109 (AC8/4a-F): taskLegsByTaskId is deliberately NOT reconstructed by
// loadMessages()/setArchiveMessages() themselves — per message.js's own comments,
// production callers are expected to seed it beforehand from the backend's
// already-reduced snapshot (hydrateBackgroundAgents(), fed by a separate
// GET /api/sessions/{id}/background_agents call stores/session.js makes before
// loadMessages()). This harness has no equivalent snapshot endpoint response to mock,
// so it reconstructs the same state that snapshot would produce by replaying each
// stored Task lifecycle frame through the exact same per-frame reducer the live path
// uses (applyTaskLifecycleFrame) — not a second, hand-rolled reduction.
function applyStoredTaskLifecycleFrames(messageStore, sessionId, rawMessages) {
  for (const msg of rawMessages) {
    if (msg.type === 'system') {
      messageStore.applyTaskLifecycleFrame(sessionId, msg.metadata?.subtype, msg.metadata, msg.timestamp)
    }
  }
}

async function replayRestPath(fixture) {
  setActivePinia(createPinia())
  const { useMessageStore } = await import('@/stores/message')
  const messageStore = useMessageStore()

  apiMock.get.mockImplementation((url) => {
    if (String(url).includes(`/api/sessions/${fixture.sessionId}/messages`)) {
      return Promise.resolve(fixture.restHistory)
    }
    return Promise.resolve({})
  })

  // Matches production's required ordering (see applyStoredTaskLifecycleFrames'
  // own comment): the real hydrateBackgroundAgents() call always runs BEFORE
  // loadMessages(), since loadMessages()'s own subagent-narration routing pass
  // depends on taskIdByLaunchToolUseId already being populated.
  applyStoredTaskLifecycleFrames(messageStore, fixture.sessionId, fixture.restHistory.messages ?? [])
  await messageStore.loadMessages(fixture.sessionId, 100000)

  return {
    messages: messageStore.messagesBySession.get(fixture.sessionId) || [],
    toolCalls: messageStore.toolCallsBySession.get(fixture.sessionId) || [],
    taskLegs: messageStore.allTaskLegEntriesForSession(fixture.sessionId),
    streamingPreview: messageStore.streamingPreviewBySession.get(fixture.sessionId) || null,
  }
}

// Issue #2109 (AC8/4a-F): third source — the archive-view reload path. Not a
// byte-for-byte drop-in of replayRestPath()'s loadMessages() call:
// setArchiveMessages() takes a flat message array and doesn't do loadMessages()'s
// own REST-shape unwrapping, so that unwrapping happens here instead. Otherwise the
// same "mock one GET, call once, snapshot store state" pattern as the other two paths.
async function replayArchivePath(fixture) {
  setActivePinia(createPinia())
  const { useMessageStore } = await import('@/stores/message')
  const messageStore = useMessageStore()

  const rawMessages = fixture.restHistory.messages ?? []
  applyStoredTaskLifecycleFrames(messageStore, fixture.sessionId, rawMessages)
  messageStore.setArchiveMessages(fixture.sessionId, rawMessages)

  return {
    messages: messageStore.messagesBySession.get(fixture.sessionId) || [],
    toolCalls: messageStore.toolCallsBySession.get(fixture.sessionId) || [],
    taskLegs: messageStore.allTaskLegEntriesForSession(fixture.sessionId),
    streamingPreview: messageStore.streamingPreviewBySession.get(fixture.sessionId) || null,
  }
}

// rafHandle/pendingText/pendingThinking are animation-frame/scratch-flush state, not
// data — never meaningfully comparable across independently-replayed stores. Keep only
// the identity-bearing fields before comparing.
function normalizeStreamingPreview(preview) {
  if (!preview) return null
  const { active, content, thinking } = preview
  return { active, content, thinking }
}

// Issue #1999 (AC1/AC2) found a genuine, pre-existing divergence between the live
// event path and the REST reload path: backend/session_coordinator.py's
// _convert_stored_message_to_websocket() reconstructed messages from stored
// StoredMessage rows for a REST reload without running them through DisplayProjection
// or message_parser.py's default-content/default-metadata synthesis the live path
// always applies — e.g. every "init"-subtype system message reloaded with content:""
// instead of the live path's synthesized "System message", and dozens of
// has_*/tool_uses/tool_results/thinking/display/model/usage metadata keys were simply
// absent rather than explicitly false/empty. Measured against the primary fixture:
// ~76% of non-tool_call messages differed in `content` on reload, and nearly every
// message was missing 5-15 metadata keys the live path always sets.
//
// Fixed in issue #2006 (field-parity in _convert_stored_message_to_websocket() plus a
// request-local DisplayProjection replay — with pagination-prefix replay so tools that
// completed on an earlier page still showed correctly on a later one — in
// get_session_messages()/get_archive_messages()). #2006 shipped a production
// regression: the DisplayProjection prefix replay ran the entire discarded [0, offset)
// prefix synchronously on the event loop on every paged request, which is quadratic in
// session length — confirmed in production by issue #2026, where a 22,334-record
// session froze the Backend for 1-3+ minutes, disconnecting every client. #2006's
// reload-path additions were reverted in issue #2028 (keeping #2014's independent
// live-path fixes — stderr storage, interrupt_success removal, DisplayProjection
// content-block feed — which never depended on the reverted code), restoring #main to
// a safe-to-run-in-production state while the correct non-quadratic, non-blocking fix
// that preserves #2006's parity goal is worked on in #2026. This reopens #2002: both
// fixtures below are expected to diverge again for exactly #2002's original reason
// until #2026 lands.
//
// mock-sdk-synthetic (T1's builder-regenerable fixture) independently reproduced the
// same divergence prior to #2026 (its rest_history.json is built by reprocessing the
// real stored messages.jsonl through the SAME real _convert_stored_message_to_
// websocket() method — see generate_synthetic_fixture.py's
// _reconstruct_rest_history_messages() — deliberately NOT built from the live path's
// own accumulator, which would make this check tautological). #2026 closed the gap
// this method causes (Part A's content/metadata synthesis, plus persisting the
// live-computed `display` value instead of never storing it at all) without
// reintroducing #2006's quadratic replay-at-read-time — see #2026's Risk Analysis for
// the structural argument for why replay-at-read-time was the wrong shape regardless
// of caching. This fixture now converges and is removed from the map below; confirming
// that on regenerable synthetic data (not just by inspection) is what makes this
// removal trustworthy rather than asserted.
//
// The `primary` fixture (issue #2017) was re-captured live against a real Anthropic API
// (claude-agent-sdk==0.2.159). After that re-capture it surfaced 5 further reload-path
// gaps in backend/session_coordinator.py left over from #2032's port of
// message_parser.py's live-path defaults (missing SystemMessage metadata defaults,
// missing `display` for client_launched/interrupt, TaskUpdatedMessage's
// `task_session_id`, tool_result content-block normalization, and legacy-branch
// comm/attachment messages skipping shared defaults). Those 5 gaps were fixed in #2042
// (see backend/session_coordinator.py's _convert_stored_message_to_websocket() and
// get_session_messages()), and this fixture's rest_history.json was regenerated via
// the real export pipeline to confirm the fix: messagesBySession now converges
// perfectly between the live and REST paths for this fixture.
//
// toolCallsBySession also now converges (fixed in #2044), closing the substantial,
// previously-hidden divergence #2042's verification pass surfaced (masked until then
// by the messages-array divergence above always failing first). Root causes fixed in
// message.js's handleToolCall()/applyDisplayMetadata()/markToolUseOrphaned():
// stale signature/timestamp on tool-call creation, a later lower-authority update
// silently overwriting an already-resolved denied/interrupted tool call, a statusRank
// tie letting a stale "failed" DisplayProjection replay overwrite "completed", and
// markToolUseOrphaned() never stamping backendState. This fixture is fully removed
// from KNOWN_DIVERGENT_FIXTURES below and now runs under the normal convergence check.
//
// mock-sdk-synthetic's flakiness (issue #2037 Stage B, fixed in #2052) was a
// two-part race: `_schedule_tool_call_update_storage()` persists a ToolCallUpdate via
// fire-and-forget `asyncio.ensure_future()` with no ordering guarantee relative to its
// triggering AssistantMessage's own storage write, and this fixture's zero-latency
// tight-loop replay (unlike real SDK timing) reliably starved that write until after
// the AssistantMessage. `get_session_messages()`'s synthetic-reconstruction dedup
// relied on a single forward pass, so an out-of-order ToolCallUpdate was missed and a
// redundant synthetic pending/completed pair was generated alongside it. The fix made
// the reload path's dedup order-independent: `stored_tool_update_ids` is now built via
// a full pre-scan of `raw_messages` before the per-message loop runs, rather than
// populated only as ToolCallUpdate records are encountered in file order.
//
// Both KNOWN_DIVERGENT_FIXTURES and KNOWN_FLAKY_FIXTURES gate on hasGeneratedFixture()
// further below — the previously committed fixture files were generated offline from
// the same messages.jsonl by generate_synthetic_fixture.py, baking in identical
// timestamps by construction, so mock-sdk-synthetic converges deterministically (and
// should run under the normal convergence check) whenever generated data isn't
// present — e.g. a standalone `npx vitest run` with no prior pytest run.
const KNOWN_DIVERGENT_FIXTURES = new Map([])

// mock-sdk-synthetic's flake is fixed (see comment above) — no fixtures are
// currently known-flaky.
const KNOWN_FLAKY_FIXTURES = new Map([])

describe('fixture equivalence — live event path vs. REST reload path (issue #1999, AC1/AC2)', () => {
  // AC1's fail-not-skip guard: listRawFixtureNames() throws (rather than returning an
  // empty list) if backend/tests/fixtures/raw/ is empty or missing, so a misconfigured
  // checkout fails this suite loudly instead of silently reporting zero tests.
  const fixtureNames = listRawFixtureNames()
  // Issue #2037 Stage B: KNOWN_DIVERGENT_FIXTURES/KNOWN_FLAKY_FIXTURES entries only
  // apply against real-pipeline-replayed data — the committed raw/{name}/ fallback used
  // when backend/tests/fixtures/generated/{name}/ is absent (e.g. a standalone `npx vitest
  // run` with no prior pytest run) converges deterministically by construction. Gating on
  // hasGeneratedFixture() keeps that fallback scenario passing normally instead of
  // asserting a divergence (or flakiness) that can't manifest against the committed data.
  const isExpectedToDiverge = name => KNOWN_DIVERGENT_FIXTURES.has(name) && hasGeneratedFixture(name)
  const isKnownFlaky = name => KNOWN_FLAKY_FIXTURES.has(name) && hasGeneratedFixture(name)
  const expectedToConverge = fixtureNames.filter(name => !isExpectedToDiverge(name) && !isKnownFlaky(name))
  const expectedToDiverge = fixtureNames.filter(name => isExpectedToDiverge(name))
  const knownFlaky = fixtureNames.filter(name => isKnownFlaky(name))

  async function checkConvergence(name) {
    const fixture = loadRawFixture(name)

    const live = await replayLivePath(fixture)
    const rest = await replayRestPath(fixture)
    const archive = await replayArchivePath(fixture)

    expect(live.messages.length).toBeGreaterThan(0)
    expect(normalizeForComparison(live.messages)).toEqual(normalizeForComparison(rest.messages))
    expect(normalizeForComparison(live.toolCalls)).toEqual(normalizeForComparison(rest.toolCalls))

    expect(normalizeForComparison(live.messages)).toEqual(normalizeForComparison(archive.messages))
    expect(normalizeForComparison(live.toolCalls)).toEqual(normalizeForComparison(archive.toolCalls))

    // Issue #2109 (AC8/4a-F): taskLegs/streamingPreview regression guard — for the
    // fixture-replay scenarios exercised here (full historical replay, nothing
    // genuinely in-flight), both are expected to be empty/equivalent across all
    // three sources by construction; the value is catching a future change that
    // breaks one path without the others.
    expect(normalizeForComparison(live.taskLegs)).toEqual(normalizeForComparison(rest.taskLegs))
    expect(normalizeForComparison(live.taskLegs)).toEqual(normalizeForComparison(archive.taskLegs))

    expect(normalizeStreamingPreview(live.streamingPreview)).toEqual(normalizeStreamingPreview(rest.streamingPreview))
    expect(normalizeStreamingPreview(live.streamingPreview)).toEqual(normalizeStreamingPreview(archive.streamingPreview))
  }

  it.each(expectedToConverge)('fixture "%s": messagesBySession and toolCallsBySession converge', checkConvergence)

  // Deliberately not `it.each(...).skip` — an expected-failure still runs the full
  // comparison every time and fails the suite the moment it unexpectedly starts
  // passing, so a backend fix can't silently go unnoticed here.
  it.fails.each(expectedToDiverge)(
    'fixture "%s": KNOWN pre-existing divergence (see KNOWN_DIVERGENT_FIXTURES) — expected to fail until fixed in backend/',
    checkConvergence
  )

  // Deliberately `it.skip.each` (unlike the it.fails.each block above): KNOWN_FLAKY_
  // FIXTURES entries are non-deterministic, not reliably-failing, so it.fails' strict
  // "must always fail" contract doesn't honestly apply here — wrapping a coin-flip
  // assertion in it.fails would make the suite intermittently report failure whenever
  // the coincidental convergence occurs. skip explicitly says "not checked right now,"
  // which is the true state, instead of implicitly asserting "reliably fails," which
  // isn't. See the mock-sdk-synthetic comment above KNOWN_DIVERGENT_FIXTURES for the
  // traced root cause and #2052 for tracking a real fix.
  it.skip.each(knownFlaky)(
    'fixture "%s": KNOWN FLAKY divergence, not deterministic (see KNOWN_FLAKY_FIXTURES / #2052)',
    checkConvergence
  )
})
