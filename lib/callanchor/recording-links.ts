import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { purposeKey } from "@/lib/crypto";

// Public recording links for exports sent to clients (owner, 2026-12-20). CallAnchor's own link is
// signed for 5 minutes, so the sheet carries `/recording/<token>` instead: anyone holding the file
// can open it without signing in, and each click asks CallAnchor for a fresh link. The token names
// one call of one client and the member who exported it; it is signed, so it can't be changed to
// reach another call. No expiry of its own: it plays until CallAnchor's retention removes the
// recording (owner). It stops when the exporting member is removed or loses CallAnchor, and
// rotating CREDENTIALS_ENCRYPTION_KEY ends every link.
const VERSION = "r1";
const ID_PATTERN = /^[\w-]{1,100}$/;

export type RecordingToken = { clientId: string; callId: string; memberId: string };

const sign = (payload: string) => createHmac("sha256", purposeKey("recording-link:v1")).update(payload).digest().subarray(0, 18);

export function recordingToken({ clientId, callId, memberId }: RecordingToken) {
  const payload = Buffer.from(`${clientId}:${callId}:${memberId}`).toString("base64url");
  return `${VERSION}.${payload}.${sign(payload).toString("base64url")}`;
}

export function readRecordingToken(token: string): RecordingToken | null {
  const [version, payload, signature] = token.split(".");
  if (version !== VERSION || !payload || !signature) return null;
  const given = Buffer.from(signature, "base64url");
  const expected = sign(payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [clientId, callId, memberId, ...rest] = Buffer.from(payload, "base64url").toString("utf8").split(":");
  if (rest.length || ![clientId, callId, memberId].every((id) => id && ID_PATTERN.test(id))) return null;
  return { clientId, callId, memberId };
}

// `origin` is this site's, so the link works from a downloaded sheet.
export const recordingUrl = (origin: string, token: RecordingToken) => `${origin}/recording/${recordingToken(token)}`;
