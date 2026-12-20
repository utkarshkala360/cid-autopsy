import { NextResponse, type NextRequest } from "next/server";
import { getJson, PortalError } from "@/lib/callanchor/portal";
import { readRecordingToken } from "@/lib/callanchor/recording-links";
import { storedCookie } from "@/lib/callanchor/session";
import { db } from "@/lib/db";

// The public recording link in call exports (see lib/callanchor/recording-links.ts). No sign-in:
// the signed token is the permission. Each click asks CallAnchor for a fresh 5-minute link with
// the exporting member's stored session and sends the browser to it. The signed link is never
// stored or logged. One CallAnchor read per click, never in bulk (SOP).
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };

const page = (status: number, message: string) =>
  new NextResponse(
    `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Call recording</title><body style="font:15px system-ui;margin:3rem;color:#334155"><p>${message}</p></body>`,
    { status, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );

const UNAVAILABLE = "This recording link can't play right now. Please ask your 360 contact to refresh access.";

export async function GET(_request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const link = readRecordingToken((await params).token);
  if (!link) return page(404, "This isn't a valid recording link.");

  // The exporting member must still be active with CallAnchor, so removing them ends their links.
  const [member] = await db()`SELECT 1 FROM members WHERE id = ${link.memberId} AND is_active = TRUE AND 'call_anchor' = ANY(apps)`;
  if (!member) return page(410, "This recording link is no longer active.");
  const cookie = await storedCookie(link.memberId);
  if (!cookie) return page(503, UNAVAILABLE);

  try {
    const reply = await getJson<{ url?: string; recordingStatus?: string }>(
      cookie,
      `/api/clients/${encodeURIComponent(link.clientId)}/calls/${encodeURIComponent(link.callId)}/recording-link`,
      15000,
    );
    if (!reply.url || !/^https:\/\//.test(reply.url)) return page(404, "This call has no recording to play.");
    return NextResponse.redirect(reply.url, { status: 302, headers });
  } catch (error) {
    if (error instanceof PortalError && error.rejected) return page(503, UNAVAILABLE);
    if (error instanceof PortalError && error.status === 404) return page(404, "This recording is no longer available. It may have been removed under the retention policy.");
    return page(502, "The recording couldn't be reached. Try the link again in a moment.");
  }
}
