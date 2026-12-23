/**
 * Issue #2487 (Portfolio P14, PR-2): deterministic large-fleet fixture for the opt-in perf harness
 * (`portfolio-perf.spec.ts`). Pure: no Playwright, no `Math.random`, no wall clock (the caller passes `nowS`),
 * so the same arguments always give the same payload (`fleetDigest`).
 *
 * Stint layout: stint k of `stintsPer` starts at `now - days * (k / stintsPer)^2` days, jittered by a seeded
 * generator, so about 40 % of a session's stints fall in the default two-week view and the rest thin out
 * towards the far end of the window. A session whose `is_processing` flag is set (every tenth) ends with an
 * open stint, like the real endpoint.
 */
export const DAY_S = 86400;
export const HOUR_S = 3600;
const TYPES = ['processing', 'paused', 'error'] as const;

export interface FleetSpec { sessions: number; stintsPer: number; days: number; seed?: number }
/** Case A: within the server caps. Case B: render-only (past the server's `max_sessions` = 1000). */
export const CASE_A: FleetSpec = { sessions: 500, stintsPer: 40, days: 90 };
export const CASE_B: FleetSpec = { sessions: 2000, stintsPer: 20, days: 90 };

export interface FleetStint { type: (typeof TYPES)[number]; start: number; end: number | null }
export interface FleetSession { session_id: string; name: string; is_processing: boolean; order: number; stints: FleetStint[] }
export interface Fleet { spec: Required<FleetSpec>; nowS: number; sessions: FleetSession[] }

/** mulberry32: tiny seeded generator, returns floats in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildFleet(spec: FleetSpec, nowS: number): Fleet {
  const full = { seed: 1, ...spec };
  const sessions: FleetSession[] = [];
  for (let i = 0; i < full.sessions; i++) {
    const r = rng(full.seed * 1_000_003 + i);
    const processing = i % 10 === 0;
    const stints: FleetStint[] = [];
    for (let k = 0; k < full.stintsPer; k++) {
      const frac = (k / full.stintsPer) ** 2;
      const start = nowS - 0.2 * HOUR_S - frac * full.days * DAY_S - r() * HOUR_S;
      const len = 300 + Math.floor(r() * 3300);
      stints.push({ type: TYPES[(k + i) % 3], start, end: Math.min(start + len, nowS - 60) });
    }
    if (processing) stints[0] = { type: 'processing', start: nowS - 12 * 60, end: null };
    sessions.push({ session_id: `synthetic-${i}`, name: `zzz-synthetic-${String(i).padStart(4, '0')}`, is_processing: processing, order: 100 + i, stints });
  }
  return { spec: full, nowS, sessions };
}

/** Rows to append to the real `GET /api/sessions` body. */
export function sessionRows(fleet: Fleet, projectId: string) {
  return fleet.sessions.map((s) => ({ session_id: s.session_id, name: s.name, project_id: projectId, state: 'active', is_processing: s.is_processing, order: s.order }));
}

/** Window-filtered stints for `GET /api/portfolio/stints`, like the real endpoint (a stint overlaps `[since, until]`). */
export function stintSessions(fleet: Fleet, projectId: string, since: number, until: number) {
  const t = fleet.nowS;
  const base = { project_id: projectId, created_at: t - 85 * DAY_S, first_seen_at: t - 85 * DAY_S, has_lifecycle_rows: true, last_activity_at: t, current_state: 'active' };
  return fleet.sessions.map((s) => ({
    ...base,
    session_id: s.session_id,
    current_is_processing: s.is_processing,
    stints: s.stints.filter((x) => (x.end ?? t) >= since && x.start <= until),
  }));
}

/** Response limits: case A mirrors the server caps, a render-only case (`sessions > 1000`) lifts them. */
export function limitsFor(fleet: Fleet) {
  return fleet.spec.sessions > 1000
    ? { max_window_days: 90, max_sessions: 100000, max_rows: 1000000, max_stints: 1000000 }
    : { max_window_days: 90, max_sessions: 1000, max_rows: 100000, max_stints: 20000 };
}

/** `serverTimeS` should be the CURRENT time (the store aligns its clock to it); `fleet.nowS` anchors only the stint layout. */
export function stintsResponse(fleet: Fleet, projectId: string, since: number, until: number, extra: unknown[] = [], serverTimeS = fleet.nowS) {
  return { server_time: serverTimeS, since, until, limits: limitsFor(fleet), sessions: [...extra, ...stintSessions(fleet, projectId, since, until)] };
}

/** Stable 32-bit FNV-1a digest of the whole fleet (determinism check). */
export function fleetDigest(fleet: Fleet): string {
  let h = 0x811c9dc5;
  const feed = (s: string) => { for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } };
  for (const s of fleet.sessions) feed(JSON.stringify(s));
  return h.toString(16).padStart(8, '0');
}

export const totalStints = (fleet: Fleet) => fleet.sessions.reduce((n, s) => n + s.stints.length, 0);
