import { NextResponse, type NextRequest } from "next/server";
import { getMember } from "@/lib/auth";
import { getJson, PortalError } from "@/lib/callanchor/portal";
import { HEALTH_PATH, storedCookie, verifyUrl } from "@/lib/callanchor/session";

// A lasting recording link for exports (owner, 2026-12-20). CallAnchor's recording-link answers
// with a signed S3 link that lasts 5 minutes, so sheets carry this address instead: each click asks
// CallAnchor for a fresh link with the member's own session and sends the browser to it. The
// signed link is never stored or logged. Only on a member's click, never in bulk (SOP).
const ID_PATTERN = /^[\w-]{1,100}$/;
const noStore = { "Cache-Control": "no-store" };

const page = (status: number, message: string) =>
  new NextResponse(
    `<!doctype html><meta charset="utf-8"><title>Recording</title><body style="font:15px system-ui;margin:3rem;color:#334155"><p>${message}</p></body>`,
    { status, headers: { ...noStore, "Content-Type": "text/html; charset=utf-8" } },
  );

export async function GET(_request: NextRequest, { params }: { params: Promise<{ clientId: string; callId: string }> }) {
  const { clientId, callId } = await params;
  const member = await getMember();
  if (!member || !member.apps.includes("call_anchor")) return page(404, "Not found.");
  if (!ID_PATTERN.test(clientId) || !ID_PATTERN.test(callId)) return page(400, "That isn't a call recording link.");
  const here = `${HEALTH_PATH}/recording/${clientId}/${callId}`;
  const cookie = await storedCookie(member.id);
  if (!cookie) return NextResponse.redirect(new URL(verifyUrl(here), _request.url));

  try {
    const link = await getJson<{ url?: string; recordingStatus?: string }>(
      cookie,
      `/api/clients/${encodeURIComponent(clientId)}/calls/${encodeURIComponent(callId)}/recording-link`,
      15000,
    );
    if (!link.url || !/^https:\/\//.test(link.url)) return page(404, `This call has no recording to play (${link.recordingStatus ?? "no recording"}).`);
    return NextResponse.redirect(link.url, { status: 302, headers: noStore });
  } catch (error) {
    if (error instanceof PortalError && error.rejected) return NextResponse.redirect(new URL(verifyUrl(here), _request.url));
    if (error instanceof PortalError && error.status === 404) return page(404, "CallAnchor has no recording for this call.");
    return page(502, "CallAnchor didn't answer. Try the link again in a moment.");
  }
}
