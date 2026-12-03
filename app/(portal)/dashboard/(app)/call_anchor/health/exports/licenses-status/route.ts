import { NextResponse, type NextRequest } from "next/server";
import { getMember } from "@/lib/auth";
import { licenseStatusRows, toCsv } from "@/lib/callanchor/exports";
import { readClientNames } from "@/lib/callanchor/store";

// The Licenses status sheet of one client as CSV, the same rows its preview shows (owner, 2026-12-03).
const ID_PATTERN = /^[\w-]{1,100}$/;
const noStore = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const member = await getMember();
  if (!member || !member.apps.includes("call_anchor")) return NextResponse.json({ error: "not found" }, { status: 404, headers: noStore });
  const clientId = request.nextUrl.searchParams.get("client");
  if (!clientId || !ID_PATTERN.test(clientId)) return NextResponse.json({ error: "pick a client" }, { status: 400, headers: noStore });
  const name = (await readClientNames()).get(clientId);
  if (!name) return NextResponse.json({ error: "unknown client" }, { status: 404, headers: noStore });
  const csv = toCsv(await licenseStatusRows(clientId));
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const file = `${name.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "client"}-licenses-status-${day}.csv`;
  return new NextResponse(csv, {
    headers: { ...noStore, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${file}"` },
  });
}
