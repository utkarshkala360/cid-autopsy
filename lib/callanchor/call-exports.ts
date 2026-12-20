import "server-only";
import { getJson } from "@/lib/callanchor/portal";

// Call records and synced records of one client, read live from CallAnchor with the member's own
// session, every field it returns (owner, 2026-12-20). The store keeps only 15 days and a few
// derived fields, so these sheets don't come from it. GET only.
//
// Call records: every contact from call-contacts, then every call of each contact from
// callees/{calleeId}: one row per call. Synced records: every CRM delivery attempt from
// callout-logs, one row per attempt, with the payload sent and the CRM's reply spread into columns.
// Fields CallAnchor adds later show up as extra columns on their own.

export type Sheet = { columns: string[]; rows: Record<string, string>[] };

type Paged<T> = { items: T[]; pagination: { page: number; limit: number; total: number; totalPages: number; hasMore: boolean } };

type Contact = { calleeId: string; calleeName?: string; calleePhone?: string; callCount?: number };
type ContactStats = { totalCalls?: number; uniqueContacts?: number };
type DisplayField = { slug?: string; label?: string; displayValue?: unknown };
type CallLog = Record<string, unknown> & { id: string; date?: string; time?: string; dispositionDisplayFields?: DisplayField[] | null };
type Callee = { profile: { id: string; name?: string; phone?: string; stats?: { total?: number }; logs?: CallLog[] } };
type CalloutEvent = Record<string, unknown> & { id: string; at: string; payloadPreview?: string; responsePreview?: string };
type Aggregate = { total?: number; delivered?: number; failed?: number };

const PAGE_SIZE = 100; // CallAnchor caps list pages at 100 rows
const CONCURRENCY = 6;

const base = (clientId: string) => `/api/clients/${encodeURIComponent(clientId)}`;

// Runs `work` over items, `CONCURRENCY` at a time, keeping their order.
async function inBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) out.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(work))));
  return out;
}

// A read that hiccups once is tried again; a second failure stops the export, so a sheet is never
// silently missing rows.
async function read<T>(cookie: string, path: string): Promise<T> {
  try {
    return await getJson<T>(cookie, path);
  } catch (error) {
    if ((error as { rejected?: boolean }).rejected) throw error;
    return getJson<T>(cookie, path);
  }
}

// Every page of a list. `max` stops early, for previews.
async function allPages<T, Extra>(cookie: string, path: string, key: (item: T) => string, max = Infinity) {
  const sep = path.includes("?") ? "&" : "?";
  const limit = Math.min(PAGE_SIZE, max);
  const first = await read<Paged<T> & Extra>(cookie, `${path}${sep}page=1&limit=${limit}`);
  const items = [...first.items];
  const last = Math.min(first.pagination.totalPages, Math.ceil(max / limit));
  const rest = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2);
  for (const page of await inBatches(rest, (p) => read<Paged<T>>(cookie, `${path}${sep}page=${p}&limit=${limit}`))) items.push(...page.items);
  // Pages shift while new rows arrive, so a row can come twice.
  const unique = [...new Map(items.map((item) => [key(item), item])).values()];
  return { first, items: unique.slice(0, max) };
}

// ---- Turning nested JSON into columns ----

const text = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

// { call: { id } } → { "call.id": … }; arrays of plain values join with "; ", other arrays stay JSON.
function flatten(value: unknown, prefix: string, out: Record<string, string>) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0 && prefix) out[prefix] = "";
    for (const [k, v] of entries) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (Array.isArray(value) && value.every((v) => v === null || typeof v !== "object")) {
    out[prefix] = value.map(text).join("; ");
  } else {
    out[prefix] = text(value);
  }
  return out;
}

// Column names in the order first seen, known ones first and in the given order.
function columnsOf(rows: Record<string, string>[], leading: string[]) {
  const seen = new Set(leading.filter((c) => rows.some((r) => c in r)));
  for (const r of rows) for (const c of Object.keys(r)) seen.add(c);
  return [...seen];
}

const IST = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "medium", hour12: true });
const ist = (iso: unknown) => (typeof iso === "string" && !Number.isNaN(Date.parse(iso)) ? IST.format(new Date(iso)) : "");

// ---- Call records ----

const CALL_COLUMNS = [
  "Call ID",
  "Date",
  "Time",
  "Day",
  "Type",
  "Agent",
  "Duration",
  "Duration (seconds)",
  "Contact ID",
  "Contact Name",
  "Contact Phone",
  "Contact Total Calls",
  "Recording Status",
  "CRM Sync Status",
  "Recording Synced",
  "Recording Available",
  "Recording URL",
  "Recording Deleted",
  "Recording Unavailable Reason",
  "Recording Permission Disabled At",
  "Disposition",
  "Disposition Note",
  "Disposition Scheduled At",
  "AI Insight Status",
  "AI Insight Error Code",
  "AI Overall Sentiment",
  "AI Sentiment Score",
  "AI Credits Used",
];

// CallAnchor's field → column. Anything not listed keeps its own name.
const CALL_FIELDS: Record<string, string> = {
  id: "Call ID",
  date: "Date",
  time: "Time",
  dayLabel: "Day",
  type: "Type",
  agent: "Agent",
  duration: "Duration",
  durationSeconds: "Duration (seconds)",
  recordingStatus: "Recording Status",
  platformSyncStatus: "CRM Sync Status",
  recordingSynced: "Recording Synced",
  recordingAvailable: "Recording Available",
  recordingDeleted: "Recording Deleted",
  recordingUnavailableReason: "Recording Unavailable Reason",
  recordingPermissionDisabledAt: "Recording Permission Disabled At",
  dispositionLabel: "Disposition",
  dispositionNote: "Disposition Note",
  dispositionScheduledAt: "Disposition Scheduled At",
  aiInsightStatus: "AI Insight Status",
  aiInsightErrorCode: "AI Insight Error Code",
  aiOverallSentiment: "AI Overall Sentiment",
  aiSentimentScore: "AI Sentiment Score",
  aiCreditsUsed: "AI Credits Used",
};

function callRow(profile: Callee["profile"], log: CallLog) {
  const row: Record<string, string> = {};
  for (const [k, v] of Object.entries(log)) {
    if (k === "dispositionDisplayFields") continue;
    flatten(v, CALL_FIELDS[k] ?? k, row);
  }
  row["Contact ID"] = profile.id;
  row["Contact Name"] = profile.name ?? "";
  row["Contact Phone"] = profile.phone ?? "";
  row["Contact Total Calls"] = text(profile.stats?.total);
  // The client's own disposition form, one column per field.
  for (const f of log.dispositionDisplayFields ?? []) row[`Disposition: ${f.label || f.slug}`] = text(f.displayValue);
  return row;
}

// "12:26 pm" on "2026-10-23" → a sortable key; newest first.
const callKey = (r: Record<string, string>) => {
  const m = /^(\d{1,2}):(\d{2})\s*([ap]m)?/i.exec(r.Time ?? "");
  const h = m ? (Number(m[1]) % 12) + (m[3]?.toLowerCase() === "pm" ? 12 : 0) : 0;
  return `${r.Date ?? ""} ${String(h).padStart(2, "0")}:${m?.[2] ?? "00"}`;
};

// Call Records carry no recording link. The lasting one is the link CallAnchor sends the CRM in a
// sync's payload (owner, 2026-12-20: wanted on call records), so `links` (call id → link, from
// syncedRecords) fills "Recording URL". A call never synced with a recording has none.
export async function callRecords(
  cookie: string,
  clientId: string,
  links: Map<string, string>,
  max = Infinity,
): Promise<Sheet & { total: number | null }> {
  // A preview reads a few contacts; their calls can still be more than `max` rows.
  const { first, items } = await allPages<Contact, { stats?: ContactStats }>(cookie, `${base(clientId)}/call-contacts`, (c) => c.calleeId, max);
  const callees = await inBatches(items, (c) => read<Callee>(cookie, `${base(clientId)}/callees/${encodeURIComponent(c.calleeId)}`));
  const byId = new Map<string, Record<string, string>>();
  for (const { profile } of callees) for (const log of profile.logs ?? []) byId.set(log.id, { ...callRow(profile, log), "Recording URL": links.get(log.id) ?? "" });
  const rows = [...byId.values()].sort((a, b) => callKey(b).localeCompare(callKey(a))).slice(0, max);
  return { columns: columnsOf(rows, CALL_COLUMNS), rows, total: first.stats?.totalCalls ?? null };
}

// ---- Synced records ----

// Call ID leads both sheets, the key for XLOOKUP/VLOOKUP between them (owner, 2026-12-20). Here a
// call has one row per attempt, newest first, so a lookup lands on its latest attempt; "Latest
// Attempt" = Yes keeps one row per call, and Attempt ID is unique per row.
const SYNC_COLUMNS = [
  "Call ID",
  "Latest Attempt",
  "Attempt ID",
  "Request ID",
  "At (IST)",
  "At (UTC)",
  "CRM",
  "Event",
  "Attempt",
  "Status",
  "HTTP Status",
  "Duration (ms)",
  "CRM Record ID",
  "Error",
  "Endpoint",
  "Contact Name",
];

const SYNC_FIELDS: Record<string, string> = {
  id: "Attempt ID",
  requestId: "Request ID",
  callId: "Call ID",
  at: "At (UTC)",
  platformId: "CRM",
  eventType: "Event",
  attempt: "Attempt",
  status: "Status",
  httpStatus: "HTTP Status",
  durationMs: "Duration (ms)",
  externalRecordId: "CRM Record ID",
  errorMessage: "Error",
  endpoint: "Endpoint",
  calleeName: "Contact Name",
};

// Payload and reply come as JSON text that CallAnchor may cut short. Whole JSON is spread into
// columns; cut-short text is kept as it came. Recording links stay in: this is an internal app and
// the download warns to use them with care (owner, 2026-12-20).
function spreadJson(preview: string | undefined, prefix: string, row: Record<string, string>) {
  if (!preview) return;
  try {
    const parsed = JSON.parse(preview) as unknown;
    if (parsed && typeof parsed === "object") {
      flatten(parsed, prefix, row);
      return;
    }
  } catch {
    // cut short
  }
  row[`${prefix} (raw)`] = preview;
}

function syncRow(event: CalloutEvent) {
  const row: Record<string, string> = {};
  for (const [k, v] of Object.entries(event)) {
    if (k === "payloadPreview" || k === "responsePreview") continue;
    flatten(v, SYNC_FIELDS[k] ?? k, row);
  }
  row["At (IST)"] = ist(event.at);
  spreadJson(event.payloadPreview, "Payload", row);
  spreadJson(event.responsePreview, "CRM Reply", row);
  return row;
}

// The payload's recording link, read from the text so a cut-short payload still gives it.
const linkOf = (preview: string | undefined) => (preview ? (/"recordingUrl"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(preview)?.[1] ?? "") : "").replace(/\\\//g, "/");

export async function syncedRecords(
  cookie: string,
  clientId: string,
  max = Infinity,
): Promise<Sheet & { total: number | null; delivered: number | null; links: Map<string, string> }> {
  const { first, items } = await allPages<CalloutEvent, { aggregate?: Aggregate }>(cookie, `${base(clientId)}/callout-logs`, (e) => e.id, max);
  const sorted = items.sort((a, b) => b.at.localeCompare(a.at));
  // Newest link per call: a retry or recording.ready can carry a fresher one.
  const links = new Map<string, string>();
  for (const e of sorted) {
    const link = linkOf(e.payloadPreview);
    const callId = typeof e.callId === "string" ? e.callId : "";
    if (link && callId && !links.has(callId)) links.set(callId, link);
  }
  const seen = new Set<unknown>();
  const rows = sorted.map((e) => {
    const latest = !seen.has(e.callId);
    seen.add(e.callId);
    return { ...syncRow(e), "Latest Attempt": latest ? "Yes" : "No" };
  });
  return { columns: columnsOf(rows, SYNC_COLUMNS), rows, total: first.aggregate?.total ?? null, delivered: first.aggregate?.delivered ?? null, links };
}
