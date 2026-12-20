import { NextResponse, type NextRequest } from "next/server";
import { checkSession, getJson, PortalError } from "@/lib/callanchor/portal";
import { readRecordingToken } from "@/lib/callanchor/recording-links";
import { openViewer, VIEWER_COOKIE, VIEWER_PATH, viewerLoginUrl } from "@/lib/callanchor/recording-viewer";

// The recording link in call exports (see lib/callanchor/recording-links.ts). No CID login: the
// person signs in to CallAnchor once with their own mobile (`/recording/login`), and every click
// asks CallAnchor for a fresh 5-minute link with *their* session, so CallAnchor decides whether
// they may hear it (owner, 2026-12-20: never our session). The signed link is never stored or
// logged. One CallAnchor read per click, never in bulk (SOP).
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };

const page = (status: number, message: string) =>
  new NextResponse(
    `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Call recording</title><body style="font:15px system-ui;margin:3rem;color:#334155"><p>${message}</p></body>`,
    { status, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );

function toLogin(request: NextRequest, here: string) {
  const response = NextResponse.redirect(new URL(viewerLoginUrl(here), request.url), { headers });
  response.cookies.delete({ name: VIEWER_COOKIE, path: VIEWER_PATH });
  return response;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const link = readRecordingToken(token);
  if (!link) return page(404, "This isn't a valid recording link.");
  const here = `${VIEWER_PATH}/${token}`;
  const cookie = openViewer(request.cookies.get(VIEWER_COOKIE)?.value);
  if (!cookie) return toLogin(request, here);

  try {
    const reply = await getJson<{ url?: string }>(
      cookie,
      `/api/clients/${encodeURIComponent(link.clientId)}/calls/${encodeURIComponent(link.callId)}/recording-link`,
      15000,
    );
    if (!reply.url || !/^https:\/\//.test(reply.url)) return page(404, "This call has no recording to play.");
    return NextResponse.redirect(reply.url, { status: 302, headers });
  } catch (error) {
    if (error instanceof PortalError && error.rejected) {
      // An expired sign-in goes back to the OTP page; a live one CallAnchor refused lacks access.
      if ((await checkSession(cookie)).status === "invalid") return toLogin(request, here);
      return page(403, "Your CallAnchor login doesn't have access to this recording.");
    }
    if (error instanceof PortalError && error.status === 404) return page(404, "This recording is no longer available. It may have been removed under the retention policy.");
    return page(502, "The recording couldn't be reached. Try the link again in a moment.");
  }
}
