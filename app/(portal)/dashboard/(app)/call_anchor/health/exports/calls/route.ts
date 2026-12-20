import { NextResponse, type NextRequest } from "next/server";
import { getMember } from "@/lib/auth";
import { callRecords, syncedRecords } from "@/lib/callanchor/call-exports";
import { csvOf, fileName } from "@/lib/callanchor/exports";
import { PortalError } from "@/lib/callanchor/portal";
import { recordingUrl } from "@/lib/callanchor/recording-links";
import { storedCookie } from "@/lib/callanchor/session";
import { readClientNames } from "@/lib/callanchor/store";
import { zip } from "@/lib/zip";

// Calls & synced records of one client (owner, 2026-12-20), read live from CallAnchor with the
// member's own session. `?part=calls` call records, `synced` CRM synced records, `both` (a button's
// "also download" box) a .zip of the two CSVs. A busy client means many reads (one per contact), hence the long limit.
export const maxDuration = 300;

const ID_PATTERN = /^[\w-]{1,100}$/;
const PARTS = ["calls", "synced", "both"] as const;
const noStore = { "Cache-Control": "no-store" };
const fail = (status: number, error: string) => NextResponse.json({ error }, { status, headers: noStore });

export async function GET(request: NextRequest) {
  const member = await getMember();
  if (!member || !member.apps.includes("call_anchor")) return fail(404, "not found");
  const params = request.nextUrl.searchParams;
  const clientId = params.get("client");
  const part = PARTS.find((p) => p === params.get("part"));
  if (!clientId || !ID_PATTERN.test(clientId)) return fail(400, "pick a client");
  if (!part) return fail(400, "pick calls, synced or both");
  const name = (await readClientNames()).get(clientId);
  if (!name) return fail(404, "unknown client");
  const cookie = await storedCookie(member.id);
  if (!cookie) return fail(401, "Sign in to CallAnchor again from the portal, then retry.");

  try {
    const origin = request.nextUrl.origin;
    const [calls, synced] = await Promise.all([
      part === "synced" ? null : callRecords(cookie, clientId, (callId) => recordingUrl(origin, { clientId, callId, memberId: member.id })),
      part === "calls" ? null : syncedRecords(cookie, clientId),
    ]);
    const callsCsv = calls && { name: fileName(name, "call-records", "csv"), data: csvOf(calls.columns, calls.rows) };
    const syncedCsv = synced && { name: fileName(name, "synced-records", "csv"), data: csvOf(synced.columns, synced.rows) };
    if (callsCsv && syncedCsv) {
      return new NextResponse(zip([callsCsv, syncedCsv]), {
        headers: { ...noStore, "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${fileName(name, "calls-and-synced-records", "zip")}"` },
      });
    }
    const file = (callsCsv ?? syncedCsv)!;
    return new NextResponse(file.data, {
      headers: { ...noStore, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${file.name}"` },
    });
  } catch (error) {
    if (error instanceof PortalError && error.rejected) return fail(401, "CallAnchor rejected the session. Sign in to CallAnchor again from the portal, then retry.");
    return fail(502, `CallAnchor didn't answer every read, so nothing was downloaded: ${error instanceof Error ? error.message : "unknown error"}. Try again.`);
  }
}
