import "server-only";
import { db } from "@/lib/db";
import { agentText, httpClass, phoneText } from "@/lib/callanchor/labels";
import {
  applySettings,
  byIssue,
  callProblem,
  CALL_STAGES,
  callTime,
  clientContext,
  clientIssues,
  syncStateOf,
  withSyncState,
  finishLicense,
  fleetLicenseContext,
  fleetStall,
  inStage,
  dueOf,
  isDelivered,
  isRecorded,
  isUploaded,
  isVerified,
  licenseHealth,
  perPhoneLicenses,
  platformIssues,
  pulse,
  lastCompleteOf,
  journeySummary,
  addToJourney,
  emptyJourney,
  JOURNEY_STEPS,
  journeyStop,
  isComplete,
  istLabel,
  type JourneySummary,
  rollUp,
  RULES,
  stageTitle,
  type CallStage,
  type ClientContext,
  type DayState,
  type Issue,
  type LicenseHealth,
  type LicenseStatus,
  type SyncState,
  type Pulse,
  type Seat,
} from "@/lib/callanchor/issues";
import { getJson, PortalError } from "@/lib/callanchor/portal";
import { istInput, parseRange, rangeCells, type TimeRange } from "@/lib/callanchor/range";
import {
  SYNC,
  optional,
  readAudit,
  readCall,
  readCallouts,
  readClientNames,
  readCalls,
  readCoverage,
  readDaily,
  readFirstDay,
  readHealthSettings,
  readIntegrationChanges,
  readInternalClients,
  readIssueState,
  readLastSyncs,
  readLicense,
  readLicenseChanges,
  readLicenseHistoryStart,
  readLicenses,
  readLogs,
  readLogsSince,
  readOpenCalls,
  readReplyShapes,
  readSnapshots,
  readStoreStatus,
  readStoredCall,
  readSuggestions,
  markVisit,
  saveIntegrations,
  saveLicenses,
  summarizeTenant,
  touchIssues,
  type Aggregate,
  type AnchorLog,
  type License,
  type OneApiStatus,
  type ReplySuggestion,
  type DayRow,
  type Snapshot,
  type StoredCall,
  type StoredCallout,
  type StoredLog,
  type Tenant,
  type TenantSummary,
} from "@/lib/callanchor/store";

// Client health. Data comes from the store (lib/callanchor/store.ts), brought up to date first, and
// issues from lib/callanchor/issues.ts. Per-client account details are read live. GETs only.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Calls read for issues: today plus a full 7-day baseline before it.
const ASSESS_DAYS = 8;

// The range a page's query asks for (lib/callanchor/range.ts), held inside the days calls are stored.
export function rangeFrom(query: Record<string, string | string[] | undefined>): TimeRange {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  return parseRange({ range: one(query.range), window: one(query.window), from: one(query.from), to: one(query.to) }, Date.now(), SYNC.retainDays);
}
// The custom range inputs' limits: the days calls are stored, up to now.
export const customBounds = () => ({ min: istInput(Date.now() - SYNC.retainDays * DAY + 60_000), max: istInput(Date.now()) });
// A range that ends now (Today, This week…) runs to the moment it's computed; a past one keeps its end.
const endsNow = (range: TimeRange) => range.to >= Date.now() - 5 * 60_000;
const settle = (range: TimeRange, now: number): TimeRange => (endsNow(range) ? { ...range, to: now } : range);
const untilOf = (range: TimeRange) => (endsNow(range) ? undefined : range.to);
const inRange = (c: StoredCall, range: TimeRange) => {
  const at = Date.parse(callTime(c)!);
  return at >= range.from && at < range.to;
};

// ---- Comparing a range with the dates before it (owner, 2026-11-19) ----
// The same numbers for the range and for the dates before it: the range from its calls, the dates
// before from the daily totals (ca_daily), counted the same way. Numbers only: no rows behind them.
export type Totals = { calls: number; due: number; delivered: number; recorded: number; uploaded: number; synced: number };
// `prev` is null when the dates before come before the store began.
export type Comparison = { label: string; days: string[]; prev: Totals | null };
const emptyTotals = (): Totals => ({ calls: 0, due: 0, delivered: 0, recorded: 0, uploaded: 0, synced: 0 });

function addCall(t: Totals, c: StoredCall, ctx: ClientContext, now: number) {
  t.calls++;
  if (inStage("due", c, ctx, now)) t.due++;
  if (isDelivered(c)) t.delivered++;
  if (isRecorded(c)) t.recorded++;
  if (isUploaded(c)) t.uploaded++;
  if (isVerified(c) && isDelivered(c)) t.synced++;
}
export function totalsOf(calls: StoredCall[], ctx: ClientContext, now: number) {
  const t = emptyTotals();
  for (const c of calls) addCall(t, c, ctx, now);
  return t;
}
function addDay(t: Totals, r: DayRow, ctx: ClientContext) {
  t.calls += r.calls;
  t.due += dueOf(r, ctx);
  t.delivered += r.delivered;
  t.recorded += r.recorded;
  t.uploaded += r.uploaded;
  t.synced += r.synced;
}
const dayStartOf = (day: string) => Date.parse(`${day}T00:00:00+05:30`);

// The daily rows of the dates a range is compared with, and whether those dates are stored at all.
async function readPrevDays(range: TimeRange, scope: { clientId?: string | null; licenseId?: string | null }) {
  const days = new Set(range.prev.days);
  const [rows, firstDay] = await Promise.all([readDaily(scope, dayStartOf(range.prev.days[0]), RULES.serverGraceMs), readFirstDay()]);
  return { rows: rows.filter((r) => days.has(r.day)), known: firstDay !== null && range.prev.days[0] >= firstDay };
}
function comparisonOf(range: TimeRange, prev: { rows: DayRow[]; known: boolean }, ctxOf: (clientId: string) => ClientContext | undefined): Comparison {
  if (!prev.known) return { label: range.prev.label, days: range.prev.days, prev: null };
  const t = emptyTotals();
  for (const r of prev.rows) {
    const ctx = ctxOf(r.clientId);
    if (ctx) addDay(t, r, ctx);
  }
  return { label: range.prev.label, days: range.prev.days, prev: t };
}

type Client = { id: string; companyName: string; plan: string; status: string; accessSuspended: boolean; licenseCount: number };

export type ContactStats = {
  totalCalls: number;
  uniqueContacts: number;
  incoming: number;
  outgoing: number;
  missed: number;
  rejected: number;
  answerRate?: number;
};

export type AuditLog = {
  id: string;
  actorDisplayName?: string | null;
  action: string;
  resourceType: string;
  occurredAt: string;
};

export type Level = "critical" | "warning" | "healthy" | "idle" | "unknown";
// Where a number leads: a filtered list of the stored items behind it (health/items).
export type Drill = { kind: "syncs" | "calls" | "logs" } & Record<string, string>;

const LEVEL_RANK: Record<Level, number> = { critical: 0, warning: 1, unknown: 2, healthy: 3, idle: 4 };
export const byLevel = (a: Level, b: Level) => LEVEL_RANK[a] - LEVEL_RANK[b];

const groupBy = <T>(rows: T[], key: (row: T) => string | null) => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (k) groups.set(k, [...(groups.get(k) ?? []), row]);
  }
  return groups;
};

const within = (call: StoredCall, now: number, ms: number) => now - Date.parse(callTime(call)!) <= ms;

// ---- Settings ----

// Applies the owner's saved thresholds to RULES. Every loader calls it first.
export async function loadSettings() {
  const saved = await readHealthSettings();
  applySettings(Object.fromEntries(saved.map((s) => [s.key, s.value])));
  return saved;
}

// ---- Internal clients ----

// Clients marked internal, and which of them to hide: all of them unless "Show internal" is ticked.
export type InternalScope = { internal: Set<string>; hidden: Set<string> };
async function internalScope(show: boolean): Promise<InternalScope> {
  const internal = await readInternalClients();
  return { internal, hidden: show ? new Set() : internal };
}

// ---- Assessing clients and licenses ----

export type Seats = {
  // Bought, from CallAnchor's account; null on snapshots saved before 5 Nov.
  purchased: number | null;
  active: number;
  assigned: number;
  loggedIn: number;
  // Active seats by use (see SeatState): calling within the unused threshold, or not.
  calling: number;
  idle: number;
  loggedOut: number;
  unassigned: number;
};

export type Assessment = {
  snapshot: Snapshot;
  ctx: ClientContext;
  // The last 24 hours of calls.
  calls: StoredCall[];
  // Client issues, license issues that weren't rolled up, and rolled-up ones, worst first.
  issues: Issue[];
  licenses: LicenseHealth[];
  level: Level;
  pulse: Pulse;
  seats: Seats;
  // CRM callouts over the last 24 hours.
  callouts: StoredCallout[];
};

function seatsOf(snapshot: Snapshot, licenses: LicenseHealth[]): Seats {
  const active = licenses.filter((h) => h.license.isActive !== false);
  return {
    purchased: snapshot.client?.licenseCount ?? null,
    active: active.length,
    assigned: active.filter((h) => h.license.memberId).length,
    loggedIn: active.filter((h) => h.license.isLoggedIn).length,
    calling: active.filter((h) => h.seat.state === "calling").length,
    idle: active.filter((h) => h.seat.state === "idle").length,
    loggedOut: active.filter((h) => h.seat.state === "loggedOut").length,
    unassigned: active.filter((h) => h.seat.state === "unassigned").length,
  };
}

// Runs the issue engine for one client, or every client when `only` is null. License hints that
// compare across the fleet (app version, device model) always see every license.
async function assess(now: number, only: string | null, live?: { tenant: TenantSummary; status: string; accessSuspended: boolean }) {
  const snapshots = await readSnapshots();
  const tenantOf = (s: Snapshot) => (live && s.clientId === only ? live.tenant : s.tenant);
  const contexts = new Map(snapshots.map((s) => [s.clientId, clientContext(tenantOf(s))]));
  const ids = (test: (ctx: ClientContext) => boolean) => [...contexts].filter(([, ctx]) => test(ctx)).map(([id]) => id);
  const weekSince = now - ASSESS_DAYS * DAY;
  const [licenses, scopedCalls, otherDays, open, rows, lastSyncs, callouts, changes, integrationChanges, starts, shapes] = await Promise.all([
    readLicenses(),
    readCalls({ clientId: only }, weekSince),
    only ? readCalls({}, now - DAY) : Promise.resolve(null),
    readOpenCalls({ clientId: only }, now - RULES.openLookbackDays * DAY, weekSince, {
      withIntegration: ids((ctx) => ctx.takesAny),
      withCallCompleted: ids((ctx) => ctx.takesCallCompleted),
    }),
    readDaily({ clientId: only }, now - 30 * DAY, RULES.serverGraceMs),
    readLastSyncs(only),
    readCallouts(only, now - DAY),
    readLicenseChanges({ clientId: only }, now - 30 * DAY),
    readIntegrationChanges(only, now - 7 * DAY),
    readLicenseHistoryStart(),
    readReplyShapes(only, now - 7 * DAY),
  ]);
  // For one client, other clients' last 24 hours are enough for the fleet-wide license hints.
  const callsByClient = groupBy(otherDays ?? scopedCalls, (c) => c.clientId);
  if (only) callsByClient.set(only, scopedCalls);
  const openByClient = groupBy(open, (c) => c.clientId);
  const rowsByClient = groupBy(rows, (r) => r.clientId);
  const licensesByClient = groupBy(licenses, (l) => l.clientId);
  const changesByClient = groupBy(changes, (c) => licenses.find((l) => l.licenseId === c.licenseId)?.clientId ?? null);
  const calloutsByClient = groupBy(callouts, (e) => e.clientId);
  const integrationChangesByClient = groupBy(integrationChanges, (c) => c.clientId);
  const shapesByClient = groupBy(shapes, (s) => s.clientId);
  const scoped = (id: string) => !only || id === only;

  const prepared = snapshots.map((snapshot) => {
    const isLive = live && snapshot.clientId === only;
    const tenant = tenantOf(snapshot);
    const status = isLive ? live.status : (snapshot.status ?? "unknown");
    const calls = callsByClient.get(snapshot.clientId) ?? [];
    const perPhone = perPhoneLicenses(calls, now);
    const health = licenseHealth(
      {
        clientId: snapshot.clientId,
        status,
        tenant,
        licenses: licensesByClient.get(snapshot.clientId) ?? [],
        calls,
        open: openByClient.get(snapshot.clientId) ?? [],
        rows: rowsByClient.get(snapshot.clientId) ?? [],
        lastSyncs: lastSyncs.licenses,
        clientLastSyncAt: lastSyncs.clients.get(snapshot.clientId)?.syncAt ?? null,
        changes: scoped(snapshot.clientId) ? (changesByClient.get(snapshot.clientId) ?? []) : [],
        historyStart: starts.get(snapshot.clientId) ?? null,
        perPhone,
      },
      now,
    );
    return { snapshot: { ...snapshot, tenant, status }, calls, health, perPhone };
  });
  const fleet = fleetLicenseContext(prepared.flatMap((p) => p.health));

  return prepared
    .filter((p) => scoped(p.snapshot.clientId))
    .map(({ snapshot, calls, health, perPhone }): Assessment => {
      const { clientId, tenant } = snapshot;
      const ctx = clientContext(tenant);
      const finished = health.map((h) => finishLicense(h, fleet, now));
      const rolled = rollUp(clientId, finished, now);
      const clientOpen = openByClient.get(clientId) ?? [];
      const day = calls.filter((c) => within(c, now, DAY));
      const last = lastSyncs.clients.get(clientId);
      const pulseOf = pulse({ rows: rowsByClient.get(clientId) ?? [], calls24h: day, pool: [...calls, ...clientOpen], ctx, now, lastSyncAt: last?.syncAt ?? null, lastCallAt: last?.callAt ?? null, lastComplete: lastCompleteOf(last) });
      const own = withSyncState(clientIssues(
        {
          clientId,
          status: snapshot.status ?? "unknown",
          accessSuspended: live && clientId === only ? live.accessSuspended : (snapshot.client?.accessSuspended ?? undefined),
          tenant,
          oneApi: snapshot.oneApi,
          callsToday: snapshot.metrics?.callsToday ?? 0,
          calls,
          open: clientOpen,
          days: pulseOf.days,
          lastSyncAt: last?.syncAt ?? null,
          callouts: calloutsByClient.get(clientId) ?? [],
          integrationChanges: integrationChangesByClient.get(clientId) ?? [],
          perPhone,
          replyShapes: shapesByClient.get(clientId) ?? [],
        },
        now,
      ), syncStateOf(last?.counts), now);
      // A shared license problem is raised once, so its client issue replaces the per-license ones.
      const licenseIssues = rolled.licenses.flatMap((h) => h.issues.filter((i) => !i.rolledUp));
      let issues = [...own, ...rolled.issues, ...licenseIssues].sort(byIssue);
      // An inactive client's issues are kept for reference, but none needs action (QA A2).
      if (snapshot.status === "inactive") issues = issues.map((i) => ({ ...i, level: "info" as const, evidence: ["The client is inactive", ...i.evidence] }));
      const worst = issues[0]?.level;
      const level: Level = !tenant
        ? "unknown"
        : worst === "critical" || worst === "warning"
          ? worst
          : day.length === 0
            ? "idle"
            : "healthy";
      return { snapshot, ctx, calls: day, issues, licenses: rolled.licenses, level, pulse: pulseOf, seats: seatsOf(snapshot, rolled.licenses), callouts: calloutsByClient.get(clientId) ?? [] };
    });
}

// Remembers which issues are open and when each began, and sets `firstAt` to the earlier of that and
// what the data shows. With a visit, marks the issues opened since it.
async function remember(issues: Issue[], lastVisit: string | null = null) {
  const seen = await touchIssues(
    issues.map((i) => ({ id: i.id, kind: i.kind, scope: i.scope, clientId: i.clientId, licenseId: i.licenseId, level: i.level, firstAt: i.trend === "state" ? null : i.firstAt })),
  );
  for (const i of issues) {
    const state = seen.get(i.id);
    if (!state) continue;
    if (!i.firstAt || state.firstSeenAt < i.firstAt) i.firstAt = state.firstSeenAt;
    if (lastVisit && state.openedAt > lastVisit) i.newSinceVisit = true;
  }
}

export const licenseCounts = (licenses: LicenseHealth[]) => ({
  total: licenses.length,
  ok: licenses.filter((h) => h.status === "healthy" || h.status === "idle").length,
  critical: licenses.filter((h) => h.status === "critical").length,
  warning: licenses.filter((h) => h.status === "warning").length,
});

// ---- Data coverage ----

export type CoverageSummary = Awaited<ReturnType<typeof readCoverage>> & { callsWithoutLog: number; callsWithCallouts: number };

function coverage(base: Awaited<ReturnType<typeof readCoverage>>, calls: StoredCall[]): CoverageSummary {
  const logsSince = base.logsSince ? Date.parse(base.logsSince) : Infinity;
  // Only calls made inside the stored log window can be missing their ingest log (finding D). A retry
  // of an older call is judged by when the call was made, from its payload (2026-11-19: all 27 such
  // "gaps" were retries of calls made before the first stored log).
  const inWindow = calls.filter((c) => {
    const made = c.startedAt ?? c.firstCalloutAt;
    return c.attempts > 0 && made !== null && Date.parse(made) >= logsSince + HOUR;
  });
  return { ...base, callsWithCallouts: inWindow.length, callsWithoutLog: inWindow.filter((c) => c.ingestedAt === null).length };
}

// ---- Fleet ----

export type FleetRow = {
  clientId: string;
  companyName: string;
  status: string;
  level: Level;
  issues: Issue[];
  calls24h: number;
  callsToday: number;
  // Delivered out of due, the one "reached the CRM" share (QA N1). Null when nothing was due.
  reached: number;
  due: number;
  reachedShare: number | null;
  recordingsVerified: number;
  recordingsSynced: number;
  openIssues: number;
  lastActivityAt: string | null;
  lastSyncAt: string | null;
  lastComplete: Pulse["lastComplete"];
  // Where the last 24 hours' calls stopped, by journey step.
  journey: JourneySummary;
  // Synced days out of days with due calls, last 7 days, and the 7-day strip.
  week: Pulse["week"];
  days: Pulse["days"];
  openDrops: number;
  seats: Seats;
  licenses: ReturnType<typeof licenseCounts>;
  integrations: string[];
  error: string | null;
};

// Failed CRM syncs across clients, titled by what's trusted (platform, HTTP code, persistence) with
// the masked replies underneath as samples.
export type ErrorGroup = { platform: string; http: number | null; calls: number; persistent: number; clients: { id: string; name: string }[]; samples: { label: string; count: number }[] };

function errorGroups(events: StoredCallout[], names: Map<string, string>): ErrorGroup[] {
  const deliveredCalls = new Set(events.filter((e) => e.status === "delivered").map((e) => e.callId));
  const groups = new Map<string, { platform: string; http: number | null; calls: Set<string>; clients: Set<string>; labels: Map<string, number> }>();
  for (const e of events) {
    if (e.status !== "failed") continue;
    const key = `${e.platformId}|${e.httpStatus ?? ""}`;
    const g = groups.get(key) ?? { platform: e.platformId, http: e.httpStatus, calls: new Set(), clients: new Set(), labels: new Map() };
    g.calls.add(e.callId);
    g.clients.add(e.clientId);
    g.labels.set(e.label, (g.labels.get(e.label) ?? 0) + 1);
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => ({
      platform: g.platform,
      http: g.http,
      calls: g.calls.size,
      persistent: [...g.calls].filter((id) => !deliveredCalls.has(id)).length,
      clients: [...g.clients].map((id) => ({ id, name: names.get(id) ?? id })),
      samples: [...g.labels.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([label, count]) => ({ label, count })),
    }))
    .sort((a, b) => b.calls - a.calls);
}

// ---- Serving page data while it's recomputed (owner, 2026-11-13: don't make the user wait) ----
// A page gets the last computed data at once; when it's out of date (below) it's recomputed in the
// background (one at a time per key), and the next refresh shows it. Only the very first read
// waits. Kept in this server's memory, so a cold instance reads once.
//
// Kept data is recomputed only when it could have changed (owner, 2026-11-23: not on every click):
// a pull saved new data, a client was marked internal or thresholds were saved (on any server, read
// from the tables as a version), or it's STALE_MS old, since issues judged on elapsed time move on
// their own. Recomputing re-reads days of calls (megabytes), so it was the bulk of database egress
// when it ran 5 seconds after any read.
const STALE_MS = 30 * 60_000;
// Older than this, a read waits for fresh data instead of showing it.
const KEEP_MS = 2 * 60 * 60_000;
// After new data is saved, a read waits this long for the recompute before falling back to the old.
const FRESH_WAIT_MS = 20_000;
const memo = new Map<string, { at: number; version?: string; value?: unknown; pending?: Promise<unknown> }>();

// What the kept data was computed from: the last finished pull and the last flag or settings change.
// A few bytes, checked at most every VERSION_CHECK_MS per server. The browser refreshes a little
// longer than this after a pull ends (APPLY_DELAY_MS in health/Progress.tsx), so every server has
// seen the new version by then.
const VERSION_CHECK_MS = 3_000;
const versionMemo: { at: number; value: string; pending?: Promise<string> } = { at: 0, value: "" };
function dataVersion(): Promise<string> {
  if (Date.now() - versionMemo.at < VERSION_CHECK_MS) return Promise.resolve(versionMemo.value);
  versionMemo.pending ??= db()`
    SELECT concat_ws('|',
      (SELECT max(finished_at) FROM ca_pull_jobs)::text,
      (SELECT max(updated_at) || ':' || count(*) FROM ca_client_flags),
      (SELECT max(updated_at) || ':' || count(*) FROM ca_health_settings)) AS v`
    .then(
      ([row]) => String(row?.v ?? ""),
      () => versionMemo.value, // the database is unreachable: keep serving what's kept
    )
    .then((value) => {
      versionMemo.value = value;
      versionMemo.at = Date.now();
      return value;
    })
    .finally(() => {
      versionMemo.pending = undefined;
    });
  return versionMemo.pending;
}

// Custom ranges add keys, so the oldest settled ones go once there are too many.
const MEMO_MAX = 200;

async function cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const version = await dataVersion();
  const now = Date.now();
  if (!memo.has(key) && memo.size >= MEMO_MAX) {
    const oldest = [...memo].filter(([, e]) => !e.pending).sort((a, b) => a[1].at - b[1].at).slice(0, memo.size - MEMO_MAX + 1);
    for (const [k] of oldest) memo.delete(k);
  }
  const entry = memo.get(key) ?? { at: 0 };
  memo.set(key, entry);
  const start = () => {
    entry.pending ??= compute()
      .then((value) => {
        entry.value = value;
        entry.at = Date.now();
        entry.version = version;
        return value;
      })
      .finally(() => {
        entry.pending = undefined;
      });
    return entry.pending as Promise<T>;
  };
  if (entry.value !== undefined && now - entry.at < KEEP_MS) {
    if (entry.version !== version) {
      // A pull saved new data (or a flag or setting changed) since this was computed. Showing the old
      // result would pass it off as the new one (owner, 2026-11-25: stale data with no sign of it
      // gives a false picture), so wait for the recompute, up to FRESH_WAIT_MS.
      const old = entry.value as T;
      const fresh = start().catch(() => old);
      return Promise.race([fresh, new Promise<T>((r) => setTimeout(() => r(old), FRESH_WAIT_MS))]);
    }
    if (now - entry.at >= STALE_MS) start().catch(() => undefined);
    return entry.value as T;
  }
  return start();
}

// After a change that alters the numbers (an internal mark, saved thresholds), the next read
// recomputes instead of serving what was kept.
export function clearHealthCache() {
  memo.clear();
}

// After a pull saved new data: pages still get the last result at once, but every key recomputes on
// its next read, and the fleet assessment they're built from is recomputed first rather than served
// stale (it would otherwise take two reads for new data, such as a phone's number, to show).
export function refreshHealthCache() {
  for (const [key, entry] of memo) {
    if (key.startsWith("assess:")) memo.delete(key);
    else entry.at = 0;
  }
}

export function loadFleetHealth(cookie: string, memberId: string, showInternal = false) {
  return cached(`fleet:${memberId}:${showInternal}`, () => computeFleetHealth(cookie, memberId, showInternal));
}

async function computeFleetHealth(cookie: string, memberId: string, showInternal = false) {
  const started = Date.now();
  await loadSettings();
  // The browser pulls what's new batch by batch with a progress bar (PullProgress); the page reads the
  // store as it stands (owner, 2026-11-13).
  void cookie;
  const pull = { errors: [] as string[] };
  const now = Date.now();
  const [everyClient, everyLog, store, cover, lastVisit, scope] = await Promise.all([
    assess(now, null),
    readLogs(null, now - DAY),
    readStoreStatus(null),
    readCoverage(null),
    markVisit(memberId, "fleet"),
    internalScope(showInternal),
  ]);
  const assessments = everyClient.filter((a) => !scope.hidden.has(a.snapshot.clientId));
  const logs = everyLog.filter((l) => !l.clientId || !scope.hidden.has(l.clientId));
  const platform = platformIssues(logs, now);
  // Clients that usually call: the denominator for a fleet-wide stall.
  const busy = assessments.filter((a) => a.snapshot.status !== "inactive" && a.pulse.days.slice(-8, -1).reduce((sum, d) => sum + d.calls, 0) / 7 >= RULES.quietMinDailyCalls).length;
  const stall = fleetStall(assessments.flatMap((a) => a.issues.filter((i) => i.kind === "client_quiet")), busy, now);
  await remember([...assessments.flatMap((a) => a.issues), ...platform, ...(stall ? [stall] : [])], lastVisit);

  const rows = assessments.map(({ snapshot, calls, issues, licenses, level, pulse: p, seats }): FleetRow => {
    const lastActivityAt = calls.reduce<string | null>((latest, c) => {
      const at = [c.lastCalloutAt, callTime(c)].filter((t): t is string => !!t).sort().pop() ?? null;
      return at && (!latest || at > latest) ? at : latest;
    }, null);
    return {
      clientId: snapshot.clientId,
      companyName: snapshot.companyName ?? snapshot.clientId,
      status: snapshot.status ?? "unknown",
      level,
      issues,
      calls24h: calls.length,
      callsToday: snapshot.metrics?.callsToday ?? 0,
      reached: p.reached.delivered,
      due: p.reached.due,
      reachedShare: p.reached.share,
      recordingsVerified: calls.filter((c) => inStage("verified", c, clientContext(snapshot.tenant), now)).length,
      recordingsSynced: calls.filter((c) => inStage("synced", c, clientContext(snapshot.tenant), now)).length,
      openIssues: issues.filter((i) => i.level !== "info").length,
      lastActivityAt: lastActivityAt ?? p.lastCallAt ?? snapshot.tenant?.lastCallAt ?? null,
      lastSyncAt: p.lastSyncAt,
      lastComplete: p.lastComplete,
      journey: p.journey,
      week: p.week,
      days: p.days.slice(-7),
      openDrops: p.openDrops,
      seats,
      licenses: licenseCounts(licenses),
      integrations: snapshot.tenant?.activeIntegrations ?? [],
      error: snapshot.tenant ? null : "CallAnchor didn't return this client's details",
    };
  });
  const names = new Map(rows.map((r) => [r.clientId, r.companyName]));
  const needsAction = [...(stall ? [stall] : []), ...assessments.flatMap((a) => a.issues)]
    .filter((i) => i.level !== "info" && !i.rolledUp)
    .sort(byIssue);
  const working = assessments.filter((a) => a.snapshot.status !== "inactive");
  const allCalls = working.flatMap((a) => a.calls);
  const sum = (pick: (a: Assessment) => number) => working.reduce((total, a) => total + pick(a), 0);

  return {
    rows: rows.sort((a, b) => byLevel(a.level, b.level) || b.openIssues - a.openIssues || b.calls24h - a.calls24h),
    internal: [...scope.internal],
    hiddenInternal: everyClient.length - assessments.length,
    needsAction,
    lastVisit,
    names: Object.fromEntries(names),
    licenseNames: Object.fromEntries(assessments.flatMap((a) => a.licenses.map((h) => [h.license.licenseId, phoneText(h.license)]))),
    platform,
    // Totals leave out inactive clients, as the table does by default (QA N9).
    totals: {
      clients: working.length,
      inactive: assessments.length - working.length,
      calls: allCalls.length,
      due: sum((a) => a.pulse.reached.due),
      reached: sum((a) => a.pulse.reached.delivered),
      verified: allCalls.filter((c) => isVerified(c)).length,
      synced: allCalls.filter((c) => isVerified(c) && isDelivered(c)).length,
      openDrops: sum((a) => a.pulse.openDrops),
      callsToday: working.reduce((total, a) => total + (a.snapshot.metrics?.callsToday ?? 0), 0),
      seats: {
        purchased: working.every((a) => a.seats.purchased !== null) ? sum((a) => a.seats.purchased ?? 0) : null,
        active: sum((a) => a.seats.active),
        assigned: sum((a) => a.seats.assigned),
        loggedIn: sum((a) => a.seats.loggedIn),
        calling: sum((a) => a.seats.calling),
        idle: sum((a) => a.seats.idle),
        loggedOut: sum((a) => a.seats.loggedOut),
        unassigned: sum((a) => a.seats.unassigned),
      } satisfies Seats,
    },
    coverage: coverage(cover, allCalls),
    pullErrors: [...new Set(pull.errors)],
    // The merged Client health page lists every license from this same read, so it doesn't assess
    // the fleet twice (owner, 2026-11-13).
    licenses: assessments.flatMap((a) => a.licenses.map((h): FleetLicense => ({ ...h, companyName: a.snapshot.companyName ?? a.snapshot.clientId }))),
    unusedAfterMs: RULES.seatUnusedMs,
    store,
    loadedAt: new Date(now).toISOString(),
    tookMs: Date.now() - started,
  };
}

// CRM errors and system log sources for the Overview's Needs action filters, over a window the
// user picks (24 hours by default; owner, 2026-11-13). Served like the fleet: last result at once.
export function loadFleetActivity(showInternal: boolean, range: TimeRange) {
  return cached(`activity:${showInternal}:${range.id}`, async () => {
    const now = Date.now();
    const until = untilOf(range);
    const [callouts, everyLog, scope, names] = await Promise.all([readCallouts(null, range.from, until), readLogs(null, range.from, until), internalScope(showInternal), readClientNames()]);
    const keep = (clientId: string | null) => !clientId || !scope.hidden.has(clientId);
    const logs = everyLog.filter((l) => keep(l.clientId));
    return {
      errors: errorGroups(callouts.filter((e) => keep(e.clientId)), names),
      sources: summarizeSources(logs),
      platform: platformIssues(logs, now, range.inText),
    };
  });
}

// Every system log source in a window, by severity: what CallAnchor logged.
function summarizeSources(logs: StoredLog[]) {
  const sources = new Map<string, { source: string; severity: string; count: number; lastAt: string; message: string }>();
  for (const log of logs) {
    const key = `${log.severity}|${log.source}`;
    const s = sources.get(key) ?? { source: log.source, severity: log.severity, count: 0, lastAt: log.occurredAt, message: log.message.slice(0, 140) };
    s.count++;
    if (log.occurredAt > s.lastAt) s.lastAt = log.occurredAt;
    sources.set(key, s);
  }
  return [...sources.values()].sort((a, b) => b.count - a.count);
}

// ---- One client ----

// CRM replies grouped by what's trusted: platform, outcome and HTTP code, then whether retries ever
// fixed it. Masked reply text sits underneath as samples of what the CRM said.
export type ReplyGroup = {
  platform: string;
  status: string;
  http: number | null;
  httpClass: string;
  events: number;
  calls: number;
  retriedCalls: number;
  // Of the calls with a failure here, how many reached the CRM in the end.
  recovered: number;
  p50Ms: number | null;
  lastAt: string;
  samples: { label: string; count: number }[];
  eventTypes: string[];
};

function summarizeReplies(events: StoredCallout[]): ReplyGroup[] {
  const deliveredCalls = new Set(events.filter((e) => e.status === "delivered").map((e) => e.callId));
  const attemptsByCall = new Map<string, number>();
  for (const e of events) attemptsByCall.set(e.callId, (attemptsByCall.get(e.callId) ?? 0) + 1);
  type Acc = { platform: string; status: string; http: number | null; events: number; calls: Set<string>; durations: number[]; lastAt: string; labels: Map<string, number>; types: Set<string> };
  const groups = new Map<string, Acc>();
  for (const e of events) {
    const key = `${e.platformId}|${e.status}|${e.httpStatus ?? ""}`;
    const g: Acc = groups.get(key) ?? { platform: e.platformId, status: e.status, http: e.httpStatus, events: 0, calls: new Set(), durations: [], lastAt: e.at, labels: new Map(), types: new Set() };
    g.events++;
    g.calls.add(e.callId);
    if (e.durationMs !== null) g.durations.push(e.durationMs);
    if (e.at > g.lastAt) g.lastAt = e.at;
    g.labels.set(e.label, (g.labels.get(e.label) ?? 0) + 1);
    g.types.add(e.eventType);
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => {
      const sorted = g.durations.sort((a, b) => a - b);
      return {
        platform: g.platform,
        status: g.status,
        http: g.http,
        httpClass: httpClass(g.http),
        events: g.events,
        calls: g.calls.size,
        retriedCalls: [...g.calls].filter((id) => (attemptsByCall.get(id) ?? 0) > 1).length,
        recovered: g.status === "failed" ? [...g.calls].filter((id) => deliveredCalls.has(id)).length : 0,
        p50Ms: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
        lastAt: g.lastAt,
        samples: [...g.labels.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([label, count]) => ({ label, count })),
        eventTypes: [...g.types],
      };
    })
    .sort((a, b) => (a.status === "failed" ? 0 : 1) - (b.status === "failed" ? 0 : 1) || b.calls - a.calls);
}

// The call journey for a set of calls: each step's count, and the stage that opens the calls lost there.
// Each step is a subset of the one before, so no bar passes 100% (QA N5).
export type FunnelStep = { label: string; count: number; stage: CallStage; lost?: { count: number; stage: CallStage; label: string } };

export function funnel(calls: StoredCall[], ctx: ClientContext, now: number) {
  const count = (stage: CallStage) => calls.filter((c) => inStage(stage, c, ctx, now)).length;
  const crm: FunnelStep[] = [
    { label: "Calls", count: calls.length, stage: "all", lost: { count: count("notSent"), stage: "notSent", label: "no callout" } },
    { label: "Sent to the CRM", count: count("sent"), stage: "sent", lost: { count: count("notAccepted"), stage: "notAccepted", label: "not accepted" } },
    { label: "Accepted by the CRM", count: count("delivered"), stage: "delivered" },
  ];
  const recording: FunnelStep[] = [
    { label: "Recorded", count: count("recorded"), stage: "recorded", lost: { count: count("notUploaded"), stage: "notUploaded", label: "not uploaded" } },
    { label: "Uploaded", count: count("uploaded"), stage: "uploaded", lost: { count: count("notVerified"), stage: "notVerified", label: "not verified" } },
    { label: "Verified", count: count("verified"), stage: "verified", lost: { count: count("notSynced"), stage: "notSynced", label: "not synced" } },
    { label: "Synced", count: count("synced"), stage: "synced" },
  ];
  const due = count("due");
  const delivered = calls.filter((c) => isDelivered(c) && inStage("due", c, ctx, now)).length;
  return {
    crm,
    recording,
    due,
    reached: delivered,
    reachedShare: due ? Math.round((delivered / due) * 1000) / 10 : null,
    noLog: count("noLog"),
    skipped: count("skipped"),
    notRecorded: count("notRecorded"),
    mislabeled: count("mislabeled"),
  };
}

// A client's and a phone's pages are kept like the fleet's (owner, 2026-11-23), so moving between
// tabs, filters and back doesn't read CallAnchor and the store again each time.
export function loadClientHealth(cookie: string, clientId: string, asked: TimeRange) {
  return cached(`client:${clientId}:${asked.id}`, () => computeClientHealth(cookie, clientId, asked));
}

async function computeClientHealth(cookie: string, clientId: string, asked: TimeRange) {
  const started = Date.now();
  await loadSettings();
  const base = `/api/clients/${clientId}`;
  // Account details are small and change, so they're read live; events come from the store.
  const [client, tenantBody, oneApi, contacts, audit, pull] = await Promise.all([
    getJson<Client>(cookie, base),
    getJson<Tenant>(cookie, `${base}/tenant`),
    optional(getJson<OneApiStatus>(cookie, `${base}/oneapi/status`)),
    optional(getJson<{ stats: ContactStats }>(cookie, `${base}/call-contacts?page=1&limit=1`)),
    optional(getJson<{ items: AuditLog[] }>(cookie, `/api/support/audit-logs?page=1&limit=25&clientId=${clientId}`)),
    Promise.resolve({ errors: [] as string[] }), // pulled by the browser with progress (PullProgress)
  ]);
  const tenant = summarizeTenant(tenantBody, client.status);
  await Promise.all([saveLicenses(clientId, tenantBody.licenses), saveIntegrations(clientId, tenant.integrations)]);
  const now = Date.now();
  const range = settle(asked, now);
  const until = untilOf(range);
  const [[assessment], calls, events, logs, [snapshot], store, cover, suggestions, lastSyncs, integrationChanges, internal, prev] = await Promise.all([
    assess(now, clientId, { tenant, status: client.status, accessSuspended: client.accessSuspended }),
    readCalls({ clientId }, range.from, until),
    readCallouts(clientId, range.from, until),
    readLogs(clientId, range.from, until),
    readSnapshots(clientId),
    readStoreStatus(clientId),
    readCoverage(clientId),
    readSuggestions(),
    readLastSyncs(clientId),
    readIntegrationChanges(clientId, now - 30 * DAY),
    readInternalClients(),
    readPrevDays(range, { clientId }),
  ]);
  if (!assessment) throw new PortalError(404, "Client not stored yet");
  await remember(assessment.issues);

  // The range's cells (hours for up to two days, else days), split by HTTP class.
  const trend = rangeCells(range).map((cell) => ({ start: new Date(cell.start).toISOString(), delivered: 0, rejected: 0, unreachable: 0, other: 0 }));
  for (const event of events) {
    const bucket = trend[Math.floor((Date.parse(event.at) - range.from) / range.cellMs)];
    if (!bucket) continue;
    const cls = httpClass(event.httpStatus);
    if (event.status === "delivered") bucket.delivered++;
    else if (event.status !== "failed") continue;
    else if (cls === "4xx") bucket.rejected++;
    else if (cls === "5xx" || cls === "no response") bucket.unreachable++;
    else bucket.other++;
  }

  // Names are read live and never stored.
  const agents = Object.fromEntries(tenantBody.licenses.map((l: License) => [l.id, l.assignedTo?.name ?? null]));
  // Each integration with when it last reached its CRM, its last callout, and its changes.
  const integrations = tenant.integrations.map((i) => ({
    ...i,
    lastSyncAt: lastSyncs.platforms.get(`${clientId}|${i.platformId}`)?.syncAt ?? null,
    lastCalloutAt: lastSyncs.platforms.get(`${clientId}|${i.platformId}`)?.calloutAt ?? null,
    changes: integrationChanges.filter((c) => c.platformId === i.platformId),
  }));

  return {
    client,
    level: assessment.level,
    issues: assessment.issues,
    internal: internal.has(clientId),
    licenses: assessment.licenses,
    licenseTotals: licenseCounts(assessment.licenses),
    historyStart: assessment.licenses.map((h) => h.baselineSince).filter((t): t is string => !!t).sort()[0] ?? null,
    agents,
    tenant,
    oneApi,
    contacts: contacts?.stats ?? null,
    audit: audit?.items ?? [],
    lifetime: (snapshot?.aggregate ?? null) as Aggregate | null,
    pulse: assessment.pulse,
    seats: assessment.seats,
    integrations,
    integrationChanges,
    funnel: funnel(calls, assessment.ctx, now),
    journey: journeySummary(calls, assessment.ctx, now),
    totals: totalsOf(calls, assessment.ctx, now),
    comparison: comparisonOf(range, prev, () => assessment.ctx),
    callCount: calls.length,
    replies: summarizeReplies(events),
    suggestions: suggestions.filter((s) => s.scope === "client" ? s.scopeId === clientId : events.some((e) => e.platformId === s.scopeId)),
    sources: summarizeSources(logs),
    trend,
    trendHourly: range.cellMs === HOUR,
    range,
    since: new Date(range.from).toISOString(),
    coverage: coverage(cover, assessment.calls),
    pullErrors: [...new Set(pull.errors)],
    store,
    loadedAt: new Date(now).toISOString(),
    tookMs: Date.now() - started,
  };
}

// ---- Licenses ----

export type FleetLicense = LicenseHealth & { companyName: string };

// Every license fleet-wide with its status, from the store.
export function loadFleetLicenses(showInternal = false) {
  return cached(`licenses:${showInternal}`, () => computeFleetLicenses(showInternal));
}

async function computeFleetLicenses(showInternal = false) {
  await loadSettings();
  const now = Date.now();
  const [everyClient, scope] = await Promise.all([assess(now, null), internalScope(showInternal)]);
  const assessments = everyClient.filter((a) => !scope.hidden.has(a.snapshot.clientId));
  const licenses: FleetLicense[] = assessments.flatMap((a) => a.licenses.map((h) => ({ ...h, companyName: a.snapshot.companyName ?? a.snapshot.clientId })));
  // Seat use per client, for the merged Licenses view: a seat is a license, and an unused seat an
  // unused license (owner, 2026-11-13).
  const clients = assessments
    .filter((a) => a.seats.active > 0 || (a.seats.purchased ?? 0) > 0)
    .map((a) => ({ clientId: a.snapshot.clientId, companyName: a.snapshot.companyName ?? a.snapshot.clientId, status: a.snapshot.status ?? "unknown", seats: a.seats }));
  return { licenses, clients, hiddenInternal: everyClient.length - assessments.length, unusedAfterMs: RULES.seatUnusedMs, loadedAt: new Date(now).toISOString() };
}

// ---- Entity tabs (owner, 2026-11-13) ----
// Issues, Clients, Licenses and Devices are one view with the entity changing: every row has its
// health, its call journey and CRM syncs over the picked range, and what needs action. Health and
// needs action are right now (open issues); the range drives the journey and CRM syncs. A device is a
// brand + model: CallAnchor gives no device id, so licenses with no model share "Unknown".

export const UNKNOWN_DEVICE = "Unknown";
export const deviceOf = (l: { deviceBrand: string | null; deviceModel: string | null }) => {
  const brand = l.deviceBrand?.trim() ?? "";
  const model = l.deviceModel?.trim() ?? "";
  if (!model) return UNKNOWN_DEVICE;
  // Some phones repeat the brand in the model ("samsung SM-A155F").
  return brand && !model.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${model}` : model;
};

// One cell of the CRM sync strip: an hour for ranges up to two days, else a day (rangeCells), from
// the range's start, as the items page reads it, so a cell's count and the calls it opens agree.
export type StripCell = { start: string; end: string; calls: number; due: number; delivered: number; state: DayState };
export type RangeStats = {
  calls: number;
  journey: JourneySummary;
  // Due calls in the range that reached the CRM: the one "reached the CRM" (CALL_STAGES.due).
  reached: { delivered: number; due: number };
  strip: StripCell[];
  // Cells at the synced rate, of cells with due calls.
  synced: number;
  active: number;
  lastCallAt: string | null;
  // Calls in the range that broke on the journey (stopped at upload, sending or the CRM), and how many
  // of those the numbers show for sure, allowing for chance: the lower end of the 95% range of the
  // broken share (Wilson), times the calls (owner, 2026-11-13: 1 of 10 and 10 of 100 are both 10%,
  // but only the second is sure). Rows sort by this within their severity.
  broke: number;
  sureLost: number;
  // The range's numbers, for the comparison with the dates before it.
  totals: Totals;
};

// The lower end of the 95% range for `part` of `whole` (Wilson score interval).
export function sureShare(part: number, whole: number) {
  if (whole === 0 || part === 0) return 0;
  const z = 1.96;
  const p = part / whole;
  const z2 = z * z;
  return Math.max(0, (p + z2 / (2 * whole) - z * Math.sqrt((p * (1 - p)) / whole + z2 / (4 * whole * whole))) / (1 + z2 / whole));
}
export type LastThrough = { at: string; callId: string; clientId: string } | null;
// `calls`: distinct calls not in the CRM across the open issues, each counted once.
export type Needs = { critical: number; warning: number; calls: number; top: string | null };
// `prev`: the same numbers on the dates before the range; null before the store began.
type EntityBase = { level: Level; levelNote: string; needs: Needs; stats: RangeStats; prev: Totals | null; lastThrough: LastThrough };
export type ClientEntity = EntityBase & { clientId: string; name: string; status: string; internal: boolean; integrations: string[]; seats: Seats; error: string | null };
export type LicenseEntity = EntityBase & {
  licenseId: string;
  last4: string | null;
  // The full number, or …1234 until it's pulled.
  phone: string;
  agentName: string | null;
  clientId: string;
  clientName: string;
  seat: Seat;
  device: string;
  appVersion: string | null;
  firmware: string | null;
  recordingEnabled: boolean | null;
  // Too new to judge against its own usual day (gone quiet): when that check starts, and whether a
  // new agent restarted it. Null once it has a full day of calls.
  learning: { readyAt: string | null; newAgent: boolean; since: string | null } | null;
  lastCallAt: string | null;
  // Never synced, stopped after syncing, some calls fail, or all synced, over every stored call.
  sync: SyncState | undefined;
};
export type DeviceEntity = EntityBase & {
  device: string;
  licenseIds: string[];
  clientIds: string[];
  statuses: Record<LicenseStatus, number>;
  appVersions: [string, number][];
  firmware: [string, number][];
  recordingOff: number;
};
export type IssueEntity = { issue: Issue; clientName: string | null; last4: string | null; phone: string | null; agentName: string | null; device: string | null; stats: RangeStats; lastThrough: LastThrough; rolledUp: boolean };

type Acc = { calls: number; journey: JourneySummary; due: number; delivered: number; totals: Totals; cells: { calls: number; due: number; delivered: number }[]; lastCallAt: string | null };
const newAcc = (cells: number): Acc => ({ calls: 0, journey: emptyJourney(), due: 0, delivered: 0, totals: emptyTotals(), cells: Array.from({ length: cells }, () => ({ calls: 0, due: 0, delivered: 0 })), lastCallAt: null });

function finishAcc(acc: Acc, range: TimeRange): RangeStats {
  const bounds = rangeCells(range);
  const strip = acc.cells.map((c, i): StripCell => {
    const rate = c.due ? (c.delivered / c.due) * 100 : 0;
    const state: DayState = c.calls === 0 ? "none" : c.due === 0 ? "quiet" : rate >= RULES.syncedDayRate ? "synced" : c.delivered > 0 ? "partial" : "failed";
    return { start: new Date(bounds[i].start).toISOString(), end: new Date(bounds[i].end).toISOString(), ...c, state };
  });
  const broke = acc.journey.stops.upload + acc.journey.stops.sent + acc.journey.stops.crm;
  return {
    broke,
    sureLost: Math.floor(sureShare(broke, acc.journey.calls) * acc.journey.calls),
    calls: acc.calls,
    journey: acc.journey,
    reached: { delivered: acc.delivered, due: acc.due },
    totals: acc.totals,
    strip,
    synced: strip.filter((c) => c.state === "synced").length,
    active: strip.filter((c) => c.state === "synced" || c.state === "partial" || c.state === "failed").length,
    lastCallAt: acc.lastCallAt,
  };
}

const LEVEL_WORDS: Record<Level, string> = { critical: "Critical", warning: "Warning", healthy: "Healthy", idle: "Idle: no calls", unknown: "Unknown: CallAnchor didn't return its details" };
const needsOf = (issues: Issue[]): Needs => {
  const open = issues.filter((i) => i.level !== "info").sort(byIssue);
  const calls = new Set(open.flatMap((i) => i.notInCrm ?? [])).size;
  return { critical: open.filter((i) => i.level === "critical").length, warning: open.filter((i) => i.level === "warning").length, calls, top: open[0]?.title ?? null };
};
const levelNote = (level: Level, needs: Needs) => (needs.top && (level === "critical" || level === "warning") ? `${LEVEL_WORDS[level]}: ${needs.top}` : LEVEL_WORDS[level]);
const laterThrough = (a: LastThrough, b: LastThrough) => (!a ? b : !b ? a : b.at > a.at ? b : a);
const top = (values: (string | null)[]) =>
  [...values.reduce((m, v) => m.set(v ?? "Not reported", (m.get(v ?? "Not reported") ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);

// The fleet's assessment, shared by every range: the issue engine is the slow part.
const assessFleet = () => cached("assess:fleet", async () => {
  await loadSettings();
  const now = Date.now();
  return { now, assessments: await assess(now, null) };
});

export function loadEntities(showInternal: boolean, range: TimeRange) {
  return cached(`entities:${showInternal}:${range.id}`, () => computeEntities(showInternal, range));
}

// Computes the preset ranges not yet in this server's memory, so switching range is instant. Ranges
// already kept refresh only when a page reads them.
export function warmEntities(showInternal: boolean) {
  const presets = (["today", "yesterday", "this-week", "last-week", "7d", "15d"] as const).map((key) => rangeFrom({ range: key }));
  return Promise.all(presets.filter((r) => !memo.has(`entities:${showInternal}:${r.id}`)).map((r) => loadEntities(showInternal, r))).then(
    () => undefined,
    () => undefined,
  );
}

async function computeEntities(showInternal: boolean, asked: TimeRange) {
  await loadSettings();
  const now = Date.now();
  const range = settle(asked, now);
  const [{ assessments: everyClient }, scope, calls, everyLog, prev] = await Promise.all([
    assessFleet(),
    internalScope(showInternal),
    readCalls({}, range.from, untilOf(range)),
    readLogs(null, now - DAY),
    readPrevDays(range, {}),
  ]);
  const assessments = everyClient.filter((a) => !scope.hidden.has(a.snapshot.clientId));
  const ctxOf = new Map(assessments.map((a) => [a.snapshot.clientId, a.ctx]));
  const licenseList = assessments.flatMap((a) => a.licenses.map((h) => ({ h, a })));
  const deviceOfLicense = new Map(licenseList.map(({ h }) => [h.license.licenseId, deviceOf(h.license)]));

  // One pass over the range's calls, into the fleet, each client, license and device.
  const cellCount = rangeCells(range).length;
  const fleet = newAcc(cellCount);
  const byClient = new Map<string, Acc>();
  const byLicense = new Map<string, Acc>();
  const byDevice = new Map<string, Acc>();
  // A client's own devices: its licenses on each model.
  const byClientDevice = new Map<string, Acc>();
  const accOf = (map: Map<string, Acc>, key: string) => map.get(key) ?? map.set(key, newAcc(cellCount)).get(key)!;
  for (const c of calls) {
    const ctx = c.clientId ? ctxOf.get(c.clientId) : undefined;
    if (!ctx) continue;
    const at = callTime(c)!;
    const cell = Math.min(cellCount - 1, Math.max(0, Math.floor((Date.parse(at) - range.from) / range.cellMs)));
    const due = inStage("due", c, ctx, now);
    const delivered = due && isDelivered(c);
    const device = c.licenseId ? deviceOfLicense.get(c.licenseId) : undefined;
    for (const acc of [
      fleet,
      accOf(byClient, c.clientId!),
      c.licenseId ? accOf(byLicense, c.licenseId) : null,
      device ? accOf(byDevice, device) : null,
      device ? accOf(byClientDevice, `${c.clientId}|${device}`) : null,
    ]) {
      if (!acc) continue;
      acc.calls++;
      addToJourney(acc.journey, c, ctx, now);
      addCall(acc.totals, c, ctx, now);
      if (due) acc.due++;
      if (delivered) acc.delivered++;
      acc.cells[cell].calls++;
      if (due) acc.cells[cell].due++;
      if (delivered) acc.cells[cell].delivered++;
      if (!acc.lastCallAt || at > acc.lastCallAt) acc.lastCallAt = at;
    }
  }
  const stats = (acc: Acc | undefined) => finishAcc(acc ?? newAcc(cellCount), range);
  // The dates before, per client, license and device, from the daily totals.
  const prevFleet = prev.known ? emptyTotals() : null;
  const prevClient = new Map<string, Totals>();
  const prevLicense = new Map<string, Totals>();
  const prevDevice = new Map<string, Totals>();
  const prevClientDevice = new Map<string, Totals>();
  const totalsIn = (map: Map<string, Totals>, key: string) => map.get(key) ?? map.set(key, emptyTotals()).get(key)!;
  if (prev.known) {
    for (const r of prev.rows) {
      const ctx = ctxOf.get(r.clientId);
      if (!ctx) continue;
      const device = r.licenseId ? deviceOfLicense.get(r.licenseId) : undefined;
      for (const t of [
        prevFleet!,
        totalsIn(prevClient, r.clientId),
        r.licenseId ? totalsIn(prevLicense, r.licenseId) : null,
        device ? totalsIn(prevDevice, device) : null,
        device ? totalsIn(prevClientDevice, `${r.clientId}|${device}`) : null,
      ]) {
        if (t) addDay(t, r, ctx);
      }
    }
  }
  const prevOf = (map: Map<string, Totals>, key: string) => (prev.known ? (map.get(key) ?? emptyTotals()) : null);
  const through = (p: Pulse["lastComplete"], clientId: string): LastThrough => (p ? { ...p, clientId } : null);

  const clients = assessments.map(({ snapshot, issues, level, seats, pulse: p }): ClientEntity => {
    const needs = needsOf(issues);
    return {
      clientId: snapshot.clientId,
      name: snapshot.companyName ?? snapshot.clientId,
      status: snapshot.status ?? "unknown",
      internal: scope.internal.has(snapshot.clientId),
      integrations: snapshot.tenant?.activeIntegrations ?? [],
      seats,
      error: snapshot.tenant ? null : "CallAnchor didn't return this client's details",
      level,
      levelNote: levelNote(level, needs),
      needs,
      stats: stats(byClient.get(snapshot.clientId)),
      prev: prevOf(prevClient, snapshot.clientId),
      lastThrough: through(p.lastComplete, snapshot.clientId),
    };
  });

  const licenses = licenseList.map(({ h, a }): LicenseEntity => {
    const needs = needsOf(h.issues);
    return {
      licenseId: h.license.licenseId,
      last4: h.license.last4,
      phone: phoneText(h.license),
      agentName: h.license.agentName,
      clientId: a.snapshot.clientId,
      clientName: a.snapshot.companyName ?? a.snapshot.clientId,
      seat: h.seat,
      device: deviceOf(h.license),
      appVersion: h.license.appVersion,
      firmware: h.license.firmware,
      recordingEnabled: h.license.recordingEnabled,
      // Only a phone with a known start is new; one whose client has no tracked calls isn't.
      learning: h.learning && h.baselineSince
        ? {
            readyAt: h.baselineSince ? new Date(Date.parse(h.baselineSince) + RULES.baselineWindows[0] * DAY).toISOString() : null,
            newAgent: h.newAgent,
            since: h.baselineSince,
          }
        : null,
      lastCallAt: h.lastCallAt,
      sync: h.sync,
      level: h.status,
      levelNote: levelNote(h.status, needs),
      needs,
      stats: stats(byLicense.get(h.license.licenseId)),
      prev: prevOf(prevLicense, h.license.licenseId),
      lastThrough: through(h.pulse.lastComplete, a.snapshot.clientId),
    };
  });

  const issuesOf = new Map(licenseList.map(({ h }) => [h.license.licenseId, h.issues]));
  const devicesFrom = (list: LicenseEntity[], acc: (device: string) => Acc | undefined, before: (device: string) => Totals | null) =>
    [...Map.groupBy(list, (l) => l.device)].map(([device, group]): DeviceEntity => {
      const statuses = { critical: 0, warning: 0, healthy: 0, idle: 0 } satisfies Record<LicenseStatus, number>;
      for (const l of group) statuses[l.level as LicenseStatus]++;
      // A device's health is its worst license's; the note says how many share it.
      const level: Level = statuses.critical ? "critical" : statuses.warning ? "warning" : statuses.healthy ? "healthy" : "idle";
      const needs = needsOf(group.flatMap((l) => issuesOf.get(l.licenseId) ?? []));
      const bad = statuses.critical + statuses.warning;
      return {
        device,
        licenseIds: group.map((l) => l.licenseId),
        clientIds: [...new Set(group.map((l) => l.clientId))],
        statuses,
        appVersions: top(group.map((l) => l.appVersion)),
        firmware: top(group.map((l) => l.firmware)),
        recordingOff: group.filter((l) => l.recordingEnabled === false).length,
        level,
        levelNote: bad ? `${LEVEL_WORDS[level]}: ${bad} of ${group.length} licenses need action${needs.top ? `, worst: ${needs.top}` : ""}` : LEVEL_WORDS[level],
        needs,
        stats: stats(acc(device)),
        prev: before(device),
        lastThrough: group.reduce<LastThrough>((best, l) => laterThrough(best, l.lastThrough), null),
      };
    });
  const devices = devicesFrom(licenses, (d) => byDevice.get(d), (d) => prevOf(prevDevice, d));
  const clientDevices = Object.fromEntries(
    [...Map.groupBy(licenses, (l) => l.clientId)].map(([clientId, list]) => [clientId, devicesFrom(list, (d) => byClientDevice.get(`${clientId}|${d}`), (d) => prevOf(prevClientDevice, `${clientId}|${d}`))]),
  );

  // Every issue once: fleet-wide ones, each client's (with license issues not rolled up), and the
  // license issues a client issue stands for, which show when a license or device is picked.
  const logs = everyLog.filter((l) => !l.clientId || !scope.hidden.has(l.clientId));
  const platform = platformIssues(logs, now);
  const busy = assessments.filter((a) => a.snapshot.status !== "inactive" && a.pulse.days.slice(-8, -1).reduce((sum, d) => sum + d.calls, 0) / 7 >= RULES.quietMinDailyCalls).length;
  const stall = fleetStall(assessments.flatMap((a) => a.issues.filter((i) => i.kind === "client_quiet")), busy, now);
  const shown = [...(stall ? [stall] : []), ...platform, ...assessments.flatMap((a) => a.issues)];
  await remember(shown);
  const rolled = licenseList.flatMap(({ h }) => h.issues.filter((i) => i.rolledUp));
  const clientById = new Map(clients.map((c) => [c.clientId, c]));
  const licenseById = new Map(licenses.map((l) => [l.licenseId, l]));
  const fleetStats = stats(fleet);
  const issues = [...shown, ...rolled].sort(byIssue).map((issue): IssueEntity => {
    const license = issue.licenseId ? licenseById.get(issue.licenseId) : undefined;
    const client = issue.clientId ? clientById.get(issue.clientId) : undefined;
    const owner = license ?? client;
    return {
      issue,
      clientName: client?.name ?? null,
      last4: license?.last4 ?? null,
      phone: license?.phone ?? null,
      agentName: license?.agentName ?? null,
      device: license?.device ?? null,
      stats: owner?.stats ?? fleetStats,
      lastThrough: owner ? owner.lastThrough : clients.reduce<LastThrough>((best, c) => laterThrough(best, c.lastThrough), null),
      rolledUp: issue.rolledUp === true,
    };
  });

  return {
    issues,
    clients,
    licenses,
    devices,
    clientDevices,
    fleet: fleetStats,
    comparison: { label: range.prev.label, days: range.prev.days, prev: prevFleet } satisfies Comparison,
    hiddenInternal: everyClient.length - assessments.length,
    unusedAfterMs: RULES.seatUnusedMs,
    range,
    loadedAt: new Date(now).toISOString(),
  };
}

// The numbers in a client's header, on every page under it: health, calls, CRM reach, licenses and
// seats, from the store. Null before the client's first pull.
export function loadClientSummary(clientId: string) {
  return cached(`summary:${clientId}`, () => computeClientSummary(clientId));
}

async function computeClientSummary(clientId: string) {
  await loadSettings();
  const now = Date.now();
  const [a] = await assess(now, clientId);
  if (!a) return null;
  const open = a.issues.filter((i) => i.level !== "info");
  return {
    level: a.level,
    calls24h: a.calls.length,
    reached: a.pulse.reached,
    lastComplete: a.pulse.lastComplete,
    lastSyncAt: a.pulse.lastSyncAt,
    openIssues: open.length,
    criticalIssues: open.filter((i) => i.level === "critical").length,
    licenses: licenseCounts(a.licenses),
    seats: a.seats,
    hasIntegration: a.ctx.hasIntegration,
    loadedAt: new Date(now).toISOString(),
  };
}

const LICENSE_FIELD_LABELS: Record<string, string> = {
  member_id: "Agent",
  status: "Assignment",
  is_active: "Active",
  is_logged_in: "Logged in",
  last_login_label: "Last login",
  device_brand: "Device brand",
  device_model: "Device model",
  firmware: "Firmware",
  app_version: "App version",
  recording_enabled: "Recording",
  call_policy: "Call capture policy",
};

// One license: its status and issues, its calls against its 7-day baseline, and its change history.
// The agent's name is read live when a CallAnchor session is available.
export function loadLicense(licenseId: string, cookie: string | null, asked: TimeRange) {
  return cached(`license:${licenseId}:${asked.id}`, () => computeLicense(licenseId, cookie, asked));
}

async function computeLicense(licenseId: string, cookie: string | null, asked: TimeRange) {
  await loadSettings();
  const now = Date.now();
  const range = settle(asked, now);
  const stored = await readLicense(licenseId);
  if (!stored) return null;
  const [[assessment], calls, changes, tenant, portal, prev] = await Promise.all([
    assess(now, stored.clientId),
    // The range, and the usual days before it for the chart's baseline.
    readCalls({ licenseId }, Math.min(range.from - RULES.baselineDays * DAY, now - ASSESS_DAYS * DAY), untilOf(range)),
    readLicenseChanges({ licenseId }, now - SYNC.snapshotDays * DAY),
    cookie ? optional(getJson<Tenant>(cookie, `/api/clients/${stored.clientId}/tenant`)) : Promise.resolve(null),
    readAudit({ licenseId }, now - SYNC.snapshotDays * DAY),
    readPrevDays(range, { licenseId }),
  ]);
  const health = assessment?.licenses.find((h) => h.license.licenseId === licenseId) ?? null;
  const ctx = assessment?.ctx ?? clientContext(null);
  const picked = calls.filter((c) => inRange(c, range));
  // Calls per cell of the range (hours for up to two days, else days) against the usual for that cell:
  // the same hour of the day, or a day, averaged over the full days before the range that this phone
  // (or its agent) has been seen, up to 7: none, then 1 to 7 (owner, 2026-11-13).
  const seenMs = health?.baselineSince ? range.from - Date.parse(health.baselineSince) : 0;
  const priorDays = Math.max(0, Math.min(RULES.baselineDays, Math.floor(seenMs / DAY)));
  const hourlyCells = range.cellMs === HOUR;
  const chart = rangeCells(range).map((cell) => ({ start: new Date(cell.start).toISOString(), calls: 0, baseline: 0 }));
  const usualByHour = Array.from({ length: 24 }, () => 0);
  let usualDay = 0;
  for (const c of calls) {
    const at = Date.parse(callTime(c)!);
    if (at >= range.from && at < range.to) {
      const cell = chart[Math.floor((at - range.from) / range.cellMs)];
      if (cell) cell.calls++;
    } else if (priorDays > 0 && at < range.from && at >= range.from - priorDays * DAY) {
      usualByHour[new Date(at + 5.5 * HOUR).getUTCHours()] += 1 / priorDays;
      usualDay += 1 / priorDays;
    }
  }
  for (const cell of chart) cell.baseline = hourlyCells ? usualByHour[new Date(Date.parse(cell.start) + 5.5 * HOUR).getUTCHours()] : usualDay;
  const live = tenant?.licenses.find((l) => l.id === licenseId);
  return {
    license: stored,
    companyName: assessment?.snapshot.companyName ?? stored.clientId,
    agent: live?.assignedTo?.name ?? null,
    health,
    funnel: funnel(picked, ctx, now),
    journey: journeySummary(picked, ctx, now),
    totals: totalsOf(picked, ctx, now),
    comparison: comparisonOf(range, prev, () => ctx),
    chart,
    hourlyCells,
    priorDays,
    range,
    calls: picked.length,
    // Agents' names aren't stored, so a reassignment names only the current agent, read live (QA L10).
    changes: changes.map((c, i) => ({
      ...c,
      label: LICENSE_FIELD_LABELS[c.field] ?? c.field,
      ...(c.field === "member_id"
        ? {
            oldValue: c.oldValue ? "an earlier agent" : "nobody",
            newValue: !c.newValue ? "nobody" : i === changes.findIndex((x) => x.field === "member_id") && live?.assignedTo?.name ? live.assignedTo.name : "a different agent",
          }
        : {}),
    })),
    // Portal events naming this license: settings changes, activation, mobile logins and logouts.
    portal,
    loadedAt: new Date(now).toISOString(),
  };
}

// ---- One issue ----

export const ISSUE_ID = /^[a-z_0-9]{1,60}\.[\w-]{1,100}$/;

// What to check, by kind of issue. Kinds not listed get the generic line.
const CHECKLISTS: Record<string, string[]> = {
  crm_auth: ["Reconnect the integration or refresh its token", "Check the CRM user is active and has API access", "Open one call's CRM request to see the exact rejection"],
  crm_rejecting_all: ["Open one failed call's CRM request and read the reply", "Ask the client whether their webhook or CRM changed today", "Retries won't fix a 4xx: the data or webhook must change"],
  crm_rejecting: ["Group the failures by reply sample to find the commonest cause", "Check whether one license or agent dominates", "Fix the data or the webhook; retries won't help a 4xx"],
  crm_unreachable: ["Check the webhook URL is reachable from outside", "Ask the client whether their server or CRM was down", "Look for 5xx replies with an error page"],
  calls_not_synced: ["Open the calls and read each one's reason", "Fix the commonest reason first: the phone, the upload or the CRM reply", "Each stays flagged until it reaches the CRM"],
  callout_missing: ["Check the integration is active and subscribed to call.completed", "Compare with CallAnchor's portal for one affected call", "Raise with CallAnchor if the integration looks right"],
  trial_skipped: ["Raise the trial's recording limit or convert the client", "Tell the client recordings are paused"],
  recordings_stuck: ["Open a call to see where the upload stopped", "Check the phone's network and storage", "Raise upload-failed lines with CallAnchor"],
  recordings_waiting: ["Check whether the phones are online", "Check background data and battery restrictions on the phones"],
  recordings_unsynced: ["Check the integration takes recording.ready or call.completed", "Open a call to see whether a callout was sent", "If none was sent after upload, it may be the upload race (open question 11)"],
  client_quiet: ["Check whether the client is calling today in CallAnchor's portal", "Check the data coverage line: our pull may be behind", "Ask whether the team is on leave"],
  late_sync: ["Open the slowest calls to see which step was slow", "Late recordings usually mean the phone was offline"],
  reply_format: ["Ask the client whether their webhook code changed", "Compare old and new reply samples"],
  license_not_recording: ["Check the phone's recording permission and dialer", "Compare with another phone of the same model", "Check the app version"],
  license_stuck_on_phone: ["Open the calls: \"Phone couldn't save the recording\" means check microphone permission and that call recording is on in the default dialer", "Check whether the phone is online", "Check battery optimisation and background data for the app", "Check free storage on the phone"],
  license_not_capturing: ["Check the agent is logged in and using the phone", "Check call capture settings and the default dialer"],
  license_never_called: ["Check the phone's default dialer and call capture policy", "Confirm the agent actually uses this number"],
  license_crm_rejects: ["Check the agent's user mapping in the CRM", "Open a failed call and compare its payload with a successful one"],
  license_no_sync: ["Open one of the phone's calls and read the CRM's reply", "Check the agent's user mapping in the CRM", "Compare its payload with a call from another phone that synced"],
  license_no_calls: ["Ask whether the agent is working on this phone", "Check the phone's default dialer and call capture policy"],
  crm_inconsistent: ["Open the day strip's bad days to see which calls failed", "Check whether failures follow one phone or one integration"],
  crm_below_usual: ["Open the calls that didn't reach the CRM", "Check whether one phone or integration explains the drop"],
  crm_duplicates: ["Open a call to see the repeated 2xx replies", "Check the CRM for duplicate records", "Ask the client to return a record id in the reply, so CallAnchor stops retrying"],
  integration_off: ["Ask the client whether switching it off was intended", "If not, switch it back on in CallAnchor"],
  account_no_integration: ["Ask whether the client expects calls in a CRM", "Set up the integration in CallAnchor"],
  platform_stall: ["Check the data coverage line: our pull may be behind", "Check CallAnchor's own portal for today's calls", "Raise with CallAnchor if their portal shows no calls either"],
};
const CHECKLIST_PREFIXES: [string, string[]][] = [
  ["integration_failing_", ["Open the failed syncs for this integration", "Compare with the integration that succeeds for the same calls", "Check the integration's endpoint and credentials"]],
  ["account_health_check_", ["Run the integration's health check in CallAnchor", "Reconnect the integration if it fails"]],
];
export const checklistFor = (kind: string) =>
  CHECKLISTS[kind] ?? CHECKLIST_PREFIXES.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? ["Open the affected items and compare them with a healthy one"];

export async function loadIssue(issueId: string) {
  await loadSettings();
  const now = Date.now();
  const [kind, scopeId] = issueId.split(".");
  const license = kind.startsWith("license_") ? await readLicense(scopeId) : null;
  const clientId = scopeId === "fleet" ? null : (license?.clientId ?? scopeId);
  const stall = kind === "platform_stall";
  const [assessments, logs, state, suggestions] = await Promise.all([
    clientId || stall ? assess(now, clientId) : Promise.resolve([] as Assessment[]),
    clientId || stall ? Promise.resolve([] as StoredLog[]) : readLogs(null, now - DAY),
    readIssueState(issueId),
    readSuggestions(),
  ]);
  const assessment = clientId ? (assessments[0] ?? null) : null;
  const fleetIssues = () => {
    if (!stall) return platformIssues(logs, now);
    const busy = assessments.filter((a) => a.snapshot.status !== "inactive" && a.pulse.days.slice(-8, -1).reduce((sum, d) => sum + d.calls, 0) / 7 >= RULES.quietMinDailyCalls).length;
    const found = fleetStall(assessments.flatMap((a) => a.issues.filter((i) => i.kind === "client_quiet")), busy, now);
    return found ? [found] : [];
  };
  // Rolled-up license issues are still on their license, so look there too.
  const issue = (clientId ? [...(assessment?.issues ?? []), ...(assessment?.licenses.flatMap((h) => h.issues) ?? [])] : fleetIssues()).find((i) => i.id === issueId) ?? null;
  if (issue && state && state.firstSeenAt < (issue.firstAt ?? "~")) issue.firstAt = state.firstSeenAt;
  const matching = (suggestions as ReplySuggestion[]).filter(
    (s) =>
      (s.scope === "client" ? s.scopeId === clientId : true) &&
      (issue?.samples ?? []).some((sample) => sample.toLowerCase().includes(s.pattern.toLowerCase())),
  );
  return {
    issue,
    state,
    clientId,
    companyName: assessment?.snapshot.companyName ?? clientId,
    license,
    checklist: checklistFor(kind),
    suggestions: matching,
    loadedAt: new Date(now).toISOString(),
  };
}

// ---- Calls behind an issue or funnel step ----

export const ITEMS_PER_PAGE = 100;

// `licenseIds` narrows to several phones, for an issue shared by some of a client's phones.
// Across all clients, internal ones are left out unless `showInternal`; a client or phone asked for
// by id is always shown.
export async function loadCallItems(
  scope: { clientId?: string; licenseId?: string; licenseIds?: string[]; showInternal?: boolean },
  stage: CallStage,
  range: TimeRange,
  page: number,
) {
  await loadSettings();
  const now = Date.now();
  const narrowed = Boolean(scope.clientId || scope.licenseId);
  const [calls, snapshots, licenses, internal] = await Promise.all([
    readCalls({ clientId: scope.clientId, licenseId: scope.licenseId }, range.from, untilOf(range)),
    readSnapshots(scope.clientId),
    readLicenses(scope.clientId),
    internalScope(narrowed || Boolean(scope.showInternal)),
  ]);
  const contexts = new Map(snapshots.map((s) => [s.clientId, clientContext(s.tenant)]));
  const phoneOf = new Map(licenses.map((l) => [l.licenseId, phoneText(l)]));
  const agentOf = new Map(licenses.map((l) => [l.licenseId, agentText(l)]));
  const none = clientContext(null);
  const phones = scope.licenseIds?.length ? new Set(scope.licenseIds) : null;
  const scoped = calls.filter((c) => !internal.hidden.has(c.clientId ?? "") && (!phones || phones.has(c.licenseId ?? "")));
  const matching = scoped.filter((c) => inStage(stage, c, contexts.get(c.clientId ?? "") ?? none, now));
  // Every stage's count in the same scope and window, for the filter panel; the same tests as the rows.
  const counts = Object.fromEntries((Object.keys(CALL_STAGES) as CallStage[]).map((s) => [s, 0])) as Record<CallStage, number>;
  for (const c of scoped) {
    const ctx = contexts.get(c.clientId ?? "") ?? none;
    for (const s of Object.keys(counts) as CallStage[]) if (inStage(s, c, ctx, now)) counts[s]++;
  }
  const items = matching.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE).map((c) => ({
    ...c,
    problem: callProblem(c, contexts.get(c.clientId ?? "") ?? none, now),
    phone: c.licenseId ? (phoneOf.get(c.licenseId) ?? null) : null,
    agent: c.licenseId ? (agentOf.get(c.licenseId) ?? null) : null,
  }));
  return { items, total: matching.length, counts, title: stageTitle(stage), phones: Object.fromEntries(phoneOf), loadedAt: new Date(now).toISOString() };
}

// ---- One call ----

export type AnchorResult = { requestId: string; log: AnchorLog | null; error: string | null };

const REQUEST_ID = /^[\w-]{1,100}$/;

// A reference id along the journey: what it is, its value, and where it opens, if anywhere.
export type JourneyId = { label: string; value: string | null; href?: string; note?: string };
export type JourneyStep = {
  key: (typeof JOURNEY_STEPS)[number]["key"];
  label: string;
  at: string | null;
  // done; stopped (broke here); waiting (inside its grace); skipped (not needed for this call);
  // unknown (we hold no record of the step).
  state: "done" | "stopped" | "waiting" | "skipped" | "unknown";
  // One plain sentence on what happened at this step.
  note: string;
  ids: JourneyId[];
};

const metaOf = (log: StoredLog | undefined) => (log?.raw?.metadata && typeof log.raw.metadata === "object" ? (log.raw.metadata as Record<string, unknown>) : {});
const text = (value: unknown) => (typeof value === "string" && value ? value : typeof value === "number" ? String(value) : null);

// Phone → app → recording uploaded → sent to the CRM → accepted, in plain words, with every id that
// links the step to the next: the phone (license), CallAnchor's call record, the upload session and
// recording file, the CRM request and the CRM's own record id.
function journey(
  call: StoredCall | null,
  callouts: StoredCallout[],
  logs: StoredLog[],
  requests: AnchorResult[],
  ctx: ClientContext,
  now: number,
  license: { licenseId: string; last4: string | null; number?: string | null } | null,
  logsSince: string | null,
): JourneyStep[] {
  const by = (source: string) => logs.find((l) => l.source === source);
  const ingest = by("mobile.call.create");
  const upload = by("mobile.recording.upload-complete") ?? by("mobile.recording.upload-init") ?? by("mobile.recording.upload-failed");
  const job = by("mobile.recording.job-processed") ?? by("mobile.recording.job-failed");
  const sync = logs.find((l) => l.source === "custom-webhook-sync" && metaOf(l).integrationId);
  const stop = call ? journeyStop(call, ctx, now) : null;
  const problem = call ? callProblem(call, ctx, now) : null;
  const recorded = call ? isRecorded(call) : false;
  const expected = ctx.takesAny || callouts.length > 0;
  const accepted = callouts.find((e) => e.status === "delivered") ?? null;
  const lastCallout = callouts.at(-1) ?? null;
  const attempts = requests.flatMap((r) => r.log?.events ?? []);
  const crmRecords = [...new Set(attempts.map((a) => a.externalRecordId).filter((id): id is string => !!id))];
  const requestIds = [...new Set(callouts.map((e) => e.requestId).filter((id): id is string => !!id))];
  const platforms = [...new Set(callouts.map((e) => e.platformId))];
  const length = call?.callSeconds;

  const phone: JourneyStep = {
    key: "phone",
    label: "Call made on the phone",
    at: call?.startedAt ?? call?.ingestedAt ?? null,
    state: call ? "done" : "unknown",
    note: call
      ? [
          call.callType ? `${call.callType[0].toUpperCase()}${call.callType.slice(1)} call` : "A call",
          length === null || length === undefined ? null : length === 0 ? "that didn't connect" : `of ${length} s`,
          license?.last4 || license?.number ? `on phone ${phoneText(license)}` : call.agentLast4 ? `by agent number …${call.agentLast4}` : null,
        ].filter(Boolean).join(" ") + "."
      : "No record of this call is stored.",
    ids: [
      { label: "Phone (license)", value: license?.licenseId ?? null, href: license ? licensePath(license.licenseId) : undefined, note: license ? undefined : "phone not known" },
      { label: "Phone's own call id", value: text(metaOf(ingest).externalCallId), note: "the app doesn't send it yet" },
    ],
  };

  // A CRM callout proves the app passed the call on: CallAnchor only sends calls it holds (owner,
  // 2026-11-19). Without the ingest log, say whether the call came before our stored logs.
  const madeAt = call ? (call.startedAt ?? call.firstCalloutAt) : null;
  const beforeLogs = madeAt !== null && logsSince !== null && madeAt < logsSince;
  const app: JourneyStep = {
    key: "app",
    label: "Picked up by the app",
    at: call?.ingestedAt ?? null,
    state: call?.ingestedAt || callouts.length || (call?.attempts ?? 0) > 0 ? "done" : "unknown",
    note: call?.ingestedAt
      ? "The CallAnchor app sent the call to CallAnchor."
      : callouts.length || (call?.attempts ?? 0) > 0
        ? `Known from the CRM callout: CallAnchor only sends a call it took in from the app. Its ingest log isn't stored${beforeLogs ? `, as the call was made before we started storing logs (${istLabel(logsSince!)})` : ""}.`
        : "Not in our stored logs. CallAnchor keeps them about 3 days, so this call came in before we stored it, or the log was missed.",
    ids: [
      { label: "CallAnchor call id", value: call?.callId ?? callouts[0]?.callId ?? null },
      { label: "Ingest log", value: ingest?.id ?? null },
    ],
  };

  const uploadIds: JourneyId[] = [
    { label: "Upload session", value: text(metaOf(upload).uploadSessionId) },
    { label: "Recording file", value: text(metaOf(upload).s3Key) },
    { label: "Processing job", value: text(metaOf(job).jobId) },
  ];
  const uploadStep: JourneyStep = (() => {
    const base = { key: "upload" as const, label: "Recording uploaded", ids: uploadIds };
    if (!call) return { ...base, at: null, state: "unknown" as const, note: "Not known." };
    if (stop === "upload") return { ...base, at: call.uploadFailedAt ?? call.unavailableAt ?? call.uploadStartedAt ?? null, state: "stopped" as const, note: `${problem ?? "The recording didn't arrive"}.` };
    if (isVerified(call)) return { ...base, at: call.verifiedAt ?? call.uploadedAt ?? null, state: "done" as const, note: "The recording reached CallAnchor and was checked." };
    if (recorded) return { ...base, at: call.uploadedAt ?? call.uploadStartedAt ?? null, state: "waiting" as const, note: call.uploadedAt ? "Uploaded, being checked." : "Waiting for the phone to upload it." };
    if (call.recordingDetail === "skipped_trial_limit") return { ...base, at: null, state: "skipped" as const, note: "Not recorded: the trial's recording limit was reached." };
    if (inStage("notConnected", call, ctx, now)) return { ...base, at: null, state: "skipped" as const, note: "The call didn't connect, so there was nothing to record." };
    return { ...base, at: null, state: "skipped" as const, note: "No recording was made on the phone for this call." };
  })();

  const sent: JourneyStep = {
    key: "sent",
    label: "Sent to the CRM",
    at: callouts[0]?.at ?? null,
    state: callouts.length ? "done" : stop === "sent" ? "stopped" : !expected ? "skipped" : "waiting",
    note: callouts.length
      ? `Sent to ${platforms.join(", ")}${callouts.length > 1 ? `, ${callouts.length} attempts` : ""}.`
      : stop === "sent"
        ? "CallAnchor never sent it to the CRM."
        : !expected
          ? "This client has no CRM integration, so nothing is sent."
          : stop === "upload"
            ? "Waits for the recording."
            : "Not sent yet.",
    ids: [
      ...requestIds.map((id, i) => ({ label: requestIds.length > 1 ? `CRM request ${i + 1}` : "CRM request", value: id, href: `#request-${id}` })),
      ...(requestIds.length ? [] : [{ label: "CRM request", value: null }]),
      { label: "Integration", value: text(metaOf(sync).integrationId) ?? platforms[0] ?? null },
    ],
  };

  const recordingSent = call?.deliveredEvents.includes("recording.ready") ?? false;
  const crm: JourneyStep = {
    key: "crm",
    label: "Accepted by the CRM",
    at: accepted?.at ?? null,
    state: accepted ? "done" : stop === "crm" ? "stopped" : !expected ? "skipped" : "waiting",
    note: accepted
      ? recordingSent
        ? "The CRM accepted the call with its recording."
        : recorded
          ? "The CRM accepted the call details; the recording hasn't reached it yet."
          : "The CRM accepted the call."
      : stop === "crm"
        ? `The CRM refused it${lastCallout?.httpStatus ? ` (HTTP ${lastCallout.httpStatus})` : lastCallout ? " (no response)" : ""}${lastCallout?.label ? `: ${lastCallout.label}` : ""}.`
        : !expected
          ? "No CRM to accept it."
          : "Not accepted yet.",
    ids: [
      ...crmRecords.map((id) => ({ label: "CRM record", value: id })),
      ...(crmRecords.length ? [] : [{ label: "CRM record", value: null, note: requests.length ? "the CRM didn't return one" : "read live when CallAnchor is connected" }]),
    ],
  };
  return [phone, app, uploadStep, sent, crm];
}

const licensePath = (licenseId: string) => `/dashboard/call_anchor/health/licenses/${encodeURIComponent(licenseId)}`;

// One call's stored history, where it stands, and, with a CallAnchor cookie, each CRM request read
// live: the payload sent and every reply. Payloads aren't stored.
export async function loadCall(callId: string, cookie: string | null) {
  await loadSettings();
  const now = Date.now();
  const [{ callouts, logs }, call, logsSince] = await Promise.all([readCall(callId), readStoredCall(callId), readLogsSince()]);
  const clientId = call?.clientId ?? logs.find((l) => l.clientId)?.clientId ?? callouts[0]?.clientId ?? null;
  const [[snapshot], license] = await Promise.all([clientId ? readSnapshots(clientId) : Promise.resolve([]), call?.licenseId ? readLicense(call.licenseId) : Promise.resolve(null)]);
  const ctx = clientContext(snapshot?.tenant ?? null);
  const requestIds = [...new Set(callouts.map((e) => e.requestId).filter((id): id is string => !!id && REQUEST_ID.test(id)))];
  const requests: AnchorResult[] =
    cookie && clientId
      ? await Promise.all(
          requestIds.map((requestId) =>
            getJson<AnchorLog>(cookie, `/api/clients/${clientId}/anchor-logs/${requestId}`).then(
              (log) => ({ requestId, log, error: null }),
              (error: unknown) => ({ requestId, log: null, error: error instanceof PortalError ? `HTTP ${error.status}` : "no response" }),
            ),
          ),
        )
      : [];
  return {
    clientId,
    companyName: snapshot?.companyName ?? clientId,
    takesRecordings: snapshot?.tenant ? ctx.takesRecordings : null,
    call,
    license,
    journey: journey(call, callouts, logs, requests, ctx, now, license ? { licenseId: license.licenseId, last4: license.last4 } : null, logsSince),
    complete: call ? isComplete(call, ctx) : false,
    stop: call ? journeyStop(call, ctx, now) : null,
    hasIntegration: snapshot?.tenant ? ctx.hasIntegration : null,
    callouts,
    logs,
    problem: call ? callProblem(call, ctx, now) : null,
    requests,
    missingRequestIds: callouts.filter((e) => !e.requestId).length,
    loadedAt: new Date(now).toISOString(),
  };
}
