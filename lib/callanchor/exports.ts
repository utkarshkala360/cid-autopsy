import "server-only";
import { db } from "@/lib/db";

// Sheets for a client's team, downloaded from the Exports tab (owner, 2026-12-03). The preview and
// the CSV come from these same rows, so what's shown is what's downloaded.

type LoginEvent = { id?: string; at?: string | null };
type RawLicense = {
  assignedTo?: { name?: string; email?: string } | null;
  lastLoginDevice?: string | null;
  lastLoginAndroidBrand?: string | null;
  lastLoginAndroidModel?: string | null;
  loginHistory?: LoginEvent[];
};

export const LICENSE_STATUS_COLUMNS = [
  "Name",
  "Phone Number",
  "Email",
  "Device Name",
  "Signed in Status",
  "Latest Activity (Date)",
  "First Outreach (Date)",
  "Session Started (Date)",
] as const;

export type LicenseStatusRow = Record<(typeof LICENSE_STATUS_COLUMNS)[number], string>;

// CallAnchor sends these as labels, "2 Nov 2026 · 04:34 pm"; the sheet wants the date part.
const dateOf = (events: LoginEvent[] | undefined, id: string) => events?.find((e) => e.id === id)?.at?.split(" · ")[0]?.trim() ?? "";

type Row = Record<string, unknown> & { raw: unknown };

const deviceOf = (raw: RawLicense, r: Row) => {
  const brand = raw.lastLoginAndroidBrand ?? (r.device_brand as string | null);
  const model = raw.lastLoginAndroidModel ?? (r.device_model as string | null);
  return brand || model ? [brand, model].filter(Boolean).join(" ") : (raw.lastLoginDevice ?? "");
};

// One row per license of the client, by agent name.
export async function licenseStatusRows(clientId: string): Promise<LicenseStatusRow[]> {
  // The license as CallAnchor last sent it (ca_licenses.raw) holds the email and the dated events.
  const rows = (await db()`
    SELECT agent_name, number, number_last4, is_logged_in, device_brand, device_model, raw
    FROM ca_licenses WHERE client_id = ${clientId} AND removed_at IS NULL`) as unknown as Row[];
  return rows
    .map((r) => {
      const raw = ((typeof r.raw === "string" ? JSON.parse(r.raw) : r.raw) ?? {}) as RawLicense;
      const last4 = r.number_last4 as string | null;
      return {
        Name: raw.assignedTo?.name ?? (r.agent_name as string | null) ?? "Unassigned",
        "Phone Number": (r.number as string | null) ?? (last4 ? `…${last4}` : ""),
        Email: raw.assignedTo?.email ?? "",
        "Device Name": deviceOf(raw, r),
        "Signed in Status": r.is_logged_in === null ? "" : r.is_logged_in ? "Signed in" : "Signed out",
        "Latest Activity (Date)": dateOf(raw.loginHistory, "latest-activity"),
        "First Outreach (Date)": dateOf(raw.loginHistory, "first-outreach"),
        "Session Started (Date)": dateOf(raw.loginHistory, "session-started"),
      };
    })
    .sort((a, b) => a.Name.localeCompare(b.Name));
}

// RFC 4180 quoting; a leading =, +, - or @ is prefixed with ' so a spreadsheet doesn't run it as a
// formula. A plain number or phone number (+919634687270, -5) is data and stays as it is.
const cell = (v: string) => {
  const safe = /^[=+\-@]/.test(v) && !/^[+-]?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

// Any sheet as CSV, with a BOM so Excel reads it as UTF-8.
export function csvOf(columns: readonly string[], rows: Record<string, string | undefined>[]) {
  const lines = [columns.map(cell).join(","), ...rows.map((r) => columns.map((c) => cell(r[c] ?? "")).join(","))];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export const toCsv = (rows: LicenseStatusRow[]) => csvOf(LICENSE_STATUS_COLUMNS, rows);

// A download name: "<client>-<what>-<IST date>.<ext>".
export function fileName(client: string, what: string, ext: string) {
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return `${client.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "client"}-${what}-${day}.${ext}`;
}
