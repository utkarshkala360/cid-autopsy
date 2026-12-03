import type { Metadata } from "next";
import { HEALTH_PATH, requireCallAnchorSession, showInternal } from "@/lib/callanchor/session";
import { LICENSE_STATUS_COLUMNS, licenseStatusRows } from "@/lib/callanchor/exports";
import { readClientNames, readInternalClients } from "@/lib/callanchor/store";
import { cardClass, labelClass, primaryButtonClass } from "@/components/ui";
import { ClientPicker } from "./ClientPicker";

export const metadata: Metadata = { title: "Exports" };

const EXPORTS = [{ key: "licenses-status", label: "Licenses status export", about: "Every license of a client: agent, phone, email, device, sign-in state and key dates." }] as const;

const EXPORTS_PATH = `${HEALTH_PATH}/exports`;

// Exports (owner, 2026-12-03): pick a sheet, pick a client, check the preview, download it as CSV.
export default async function ExportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  await requireCallAnchorSession(EXPORTS_PATH);
  const picked = EXPORTS.find((e) => e.key === query.export) ?? EXPORTS[0];
  const [names, internal, withInternal] = await Promise.all([readClientNames(), readInternalClients(), showInternal()]);
  const clientId = typeof query.client === "string" && names.has(query.client) ? query.client : null;
  // Internal clients are listed only while "Show internal clients" is ticked, unless one is already picked.
  const clients = [...names]
    .filter(([id]) => withInternal || !internal.has(id) || id === clientId)
    .sort((a, b) => a[1].localeCompare(b[1]));
  const rows = clientId ? await licenseStatusRows(clientId) : null;
  const signedIn = rows?.filter((r) => r["Signed in Status"] === "Signed in").length ?? 0;

  return (
    <div className="space-y-4">
      <div className={`${cardClass} space-y-5 p-5`}>
        <div>
          <p className={labelClass}>Export</p>
          <div className="flex flex-wrap gap-2">
            {EXPORTS.map((e) => (
              <span
                key={e.key}
                aria-current={e.key === picked.key ? "true" : undefined}
                className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-2 text-sm font-medium text-indigo-700"
              >
                {e.label}
              </span>
            ))}
          </div>
          <p className="mt-2 text-sm text-slate-500">{picked.about}</p>
        </div>
        <ClientPicker exportKey={picked.key} clients={clients} value={clientId} />
      </div>

      {rows && clientId && (
        <div className={cardClass}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Preview · {names.get(clientId)}</h2>
              <p className="text-xs text-slate-500">
                {rows.length} {rows.length === 1 ? "license" : "licenses"} · {signedIn} signed in
              </p>
            </div>
            {rows.length > 0 && (
              <a href={`${EXPORTS_PATH}/${picked.key}?${new URLSearchParams({ client: clientId })}`} download className={primaryButtonClass}>
                Download CSV
              </a>
            )}
          </div>
          {rows.length === 0 ? (
            <p className="px-5 py-6 text-sm text-slate-500">This client has no licenses yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                  <tr>
                    {LICENSE_STATUS_COLUMNS.map((c) => (
                      <th key={c} className="whitespace-nowrap px-4 py-2">{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map((r, i) => (
                    <tr key={i} className="hover:bg-slate-50">
                      {LICENSE_STATUS_COLUMNS.map((c) => (
                        <td key={c} className="whitespace-nowrap px-4 py-2 text-slate-700">
                          {c === "Signed in Status" && r[c] ? (
                            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${r[c] === "Signed in" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`}>{r[c]}</span>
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
          )}
        </div>
      )}
    </div>
  );
}
