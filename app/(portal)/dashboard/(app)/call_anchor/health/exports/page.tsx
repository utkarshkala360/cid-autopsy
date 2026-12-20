import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { HEALTH_PATH, requireCallAnchorSession, showInternal, storedCookie } from "@/lib/callanchor/session";
import { LICENSE_STATUS_COLUMNS, licenseStatusRows } from "@/lib/callanchor/exports";
import { callRecords, syncedRecords, type Sheet } from "@/lib/callanchor/call-exports";
import { PortalError } from "@/lib/callanchor/portal";
import { recordingUrl } from "@/lib/callanchor/recording-links";
import { readClientNames, readInternalClients } from "@/lib/callanchor/store";
import { cardClass, labelClass, primaryButtonClass } from "@/components/ui";
import { ClientPicker } from "./ClientPicker";
import { DownloadButtons } from "./DownloadButtons";

export const metadata: Metadata = { title: "Exports" };

const EXPORTS = [
  { key: "licenses-status", label: "Licenses status export", about: "Every license of a client: agent, phone, email, device, sign-in state and key dates." },
  {
    key: "calls",
    label: "Calls & synced records export",
    about:
      "Every call of a client and every CRM sync attempt, with all the fields CallAnchor returns, read live. Download call records or synced records, ticking the box to get the other one too. Both sheets carry recording links. A call record's link opens through this portal (sign-in needed) and fetches a fresh recording each time.",
  },
] as const;

const EXPORTS_PATH = `${HEALTH_PATH}/exports`;
const PREVIEW_CONTACTS = 10;
const PREVIEW_SYNCS = 20;

// Exports (owner, 2026-12-03; calls & synced records 2026-12-20): pick a sheet, pick a client,
// check the preview, download it as CSV.
export default async function ExportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const { member } = await requireCallAnchorSession(EXPORTS_PATH);
  const picked = EXPORTS.find((e) => e.key === query.export) ?? EXPORTS[0];
  const [names, internal, withInternal] = await Promise.all([readClientNames(), readInternalClients(), showInternal()]);
  const clientId = typeof query.client === "string" && names.has(query.client) ? query.client : null;
  // Internal clients are listed only while "Show internal clients" is ticked, unless one is already picked.
  const clients = [...names]
    .filter(([id]) => withInternal || !internal.has(id) || id === clientId)
    .sort((a, b) => a[1].localeCompare(b[1]));

  return (
    <div className="space-y-4">
      <div className={`${cardClass} space-y-5 p-5`}>
        <div>
          <p className={labelClass}>Export</p>
          <div className="flex flex-wrap gap-2">
            {EXPORTS.map((e) => {
              const params = new URLSearchParams({ export: e.key });
              if (clientId) params.set("client", clientId);
              const on = e.key === picked.key;
              return (
                <Link
                  key={e.key}
                  href={`${EXPORTS_PATH}?${params}`}
                  aria-current={on ? "true" : undefined}
                  className={`rounded-lg border px-3 py-2 text-sm font-medium ${on ? "border-indigo-300 bg-indigo-50 text-indigo-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"}`}
                >
                  {e.label}
                </Link>
              );
            })}
          </div>
          <p className="mt-2 text-sm text-slate-500">{picked.about}</p>
        </div>
        <ClientPicker exportKey={picked.key} clients={clients} value={clientId} />
      </div>

      {clientId && picked.key === "licenses-status" && <LicensesPreview clientId={clientId} clientName={names.get(clientId)!} />}
      {clientId && picked.key === "calls" && <CallsPreview memberId={member.id} clientId={clientId} clientName={names.get(clientId)!} />}
    </div>
  );
}

async function LicensesPreview({ clientId, clientName }: { clientId: string; clientName: string }) {
  const rows = await licenseStatusRows(clientId);
  const signedIn = rows.filter((r) => r["Signed in Status"] === "Signed in").length;
  return (
    <div className={cardClass}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Preview · {clientName}</h2>
          <p className="text-xs text-slate-500">
            {rows.length} {rows.length === 1 ? "license" : "licenses"} · {signedIn} signed in
          </p>
        </div>
        {rows.length > 0 && (
          <a href={`${EXPORTS_PATH}/licenses-status?${new URLSearchParams({ client: clientId })}`} download className={primaryButtonClass}>
            Download CSV
          </a>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="px-5 py-6 text-sm text-slate-500">This client has no licenses yet.</p>
      ) : (
        <SheetTable sheet={{ columns: [...LICENSE_STATUS_COLUMNS], rows }} chip="Signed in Status" />
      )}
    </div>
  );
}

// A sample from the start of each list, built by the same code as the download.
async function CallsPreview({ memberId, clientId, clientName }: { memberId: string; clientId: string; clientName: string }) {
  const cookie = await storedCookie(memberId);
  let calls: Awaited<ReturnType<typeof callRecords>>;
  let synced: Awaited<ReturnType<typeof syncedRecords>>;
  try {
    if (!cookie) throw new PortalError(401, "session");
    const h = await headers();
    const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
    [calls, synced] = await Promise.all([callRecords(cookie, clientId, (callId) => recordingUrl(origin, { clientId, callId, memberId }), PREVIEW_CONTACTS), syncedRecords(cookie, clientId, PREVIEW_SYNCS)]);
  } catch (error) {
    const rejected = error instanceof PortalError && error.rejected;
    return (
      <div className={`${cardClass} px-5 py-6 text-sm text-red-600`}>
        {rejected
          ? "CallAnchor rejected the session. Sign in to CallAnchor again, then reload this page."
          : `Couldn't read this client from CallAnchor: ${error instanceof Error ? error.message : "unknown error"}. Reload to try again.`}
      </div>
    );
  }
  const href = `${EXPORTS_PATH}/calls?${new URLSearchParams({ client: clientId })}`;
  const count = (n: number | null, one: string, many: string) => (n === null ? `? ${many}` : `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`);

  return (
    <div className="space-y-4">
      <div className={cardClass}>
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">{clientName}</h2>
            <p className="text-xs text-slate-500">
              {count(calls.total, "call", "calls")} · {count(synced.total, "sync attempt", "sync attempts")}
              {synced.delivered !== null && ` (${synced.delivered.toLocaleString("en-IN")} delivered)`}, as CallAnchor counts them now
            </p>
          </div>
          <DownloadButtons href={href} />
        </div>
      </div>
      <PreviewCard title="Call records" note={`Newest calls of the ${PREVIEW_CONTACTS} most recently called contacts · ${calls.columns.length} columns`} sheet={calls} empty="This client has no calls yet." />
      <PreviewCard title="Synced records" note={`Newest ${PREVIEW_SYNCS} CRM sync attempts · ${synced.columns.length} columns`} sheet={synced} empty="This client has no CRM sync attempts yet." chip="Status" />
    </div>
  );
}

function PreviewCard({ title, note, sheet, empty, chip }: { title: string; note: string; sheet: Sheet; empty: string; chip?: string }) {
  return (
    <div className={cardClass}>
      <div className="border-b border-slate-200 px-5 py-3">
        <h3 className="text-sm font-semibold text-slate-900">Preview · {title}</h3>
        <p className="text-xs text-slate-500">{note}. The download holds every row.</p>
      </div>
      {sheet.rows.length === 0 ? <p className="px-5 py-6 text-sm text-slate-500">{empty}</p> : <SheetTable sheet={sheet} chip={chip} />}
    </div>
  );
}

const GOOD = new Set(["Signed in", "delivered", "synced"]);

function SheetTable({ sheet, chip }: { sheet: Sheet; chip?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
          <tr>
            {sheet.columns.map((c) => (
              <th key={c} className="whitespace-nowrap px-4 py-2">{c}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {sheet.rows.map((r, i) => (
            <tr key={i} className="hover:bg-slate-50">
              {sheet.columns.map((c) => (
                <td key={c} className="max-w-xs truncate whitespace-nowrap px-4 py-2 text-slate-700" title={(r[c] ?? "").length > 40 ? r[c] : undefined}>
                  {c === "Recording URL" && r[c] ? (
                    <a href={r[c]} target="_blank" rel="noreferrer" className="font-medium text-indigo-600 hover:underline">
                      Play
                    </a>
                  ) : c === chip && r[c] ? (
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${GOOD.has(r[c]) ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`}>{r[c]}</span>
                  ) : (
                    r[c] || <span className="text-slate-300">—</span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
