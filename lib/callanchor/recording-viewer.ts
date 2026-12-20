import "server-only";
import { cookies, headers } from "next/headers";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";

// Who is playing a public recording link (owner, 2026-12-20): the person signs in to CallAnchor
// once with their own mobile and OTP, and their own CallAnchor session, sealed, stays in this
// browser's cookie. Every recording is then read with their session, so CallAnchor decides what
// they may hear. No CID session or stored member session is ever used for these links.
export const VIEWER_COOKIE = "ca_recording_viewer";
export const VIEWER_PATH = "/recording";
export const VIEWER_LOGIN_PATH = `${VIEWER_PATH}/login`;
const CONTEXT = "callanchor_recording_viewer";
const MAX_AGE = 30 * 24 * 60 * 60;

export const sealViewer = (cookie: string) => encrypt(cookie, CONTEXT);
export function openViewer(sealed: string | undefined) {
  if (!sealed) return null;
  try {
    return decrypt(sealed, CONTEXT);
  } catch {
    return null;
  }
}

export const viewerCookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: VIEWER_PATH, maxAge: MAX_AGE } as const;

export async function saveViewer(cookie: string) {
  (await cookies()).set(VIEWER_COOKIE, sealViewer(cookie), viewerCookieOptions);
}

// Only a recording link may be the place to return to, so the login can't be an open redirect.
const LINK_PATTERN = /^\/recording\/r1\.[\w-]+\.[\w-]+$/;
export const safeRecordingNext = (next: string | undefined) => (next && LINK_PATTERN.test(next) ? next : null);
export const viewerLoginUrl = (next: string) => `${VIEWER_LOGIN_PATH}?${new URLSearchParams({ next })}`;

// Each send places a real phone call, so attempts are limited per mobile and per browser address.
const SCOPE = "recording_otp";
const MAX_PER_MOBILE = 6;
const MAX_PER_IP = 20;

export async function viewerIp() {
  const h = await headers();
  return h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

export async function viewerLimitReached(mobile: string, ip: string) {
  const [row] = await db()`
    SELECT count(*) FILTER (WHERE username = ${mobile}) AS by_mobile, count(*) FILTER (WHERE ip = ${ip}) AS by_ip
    FROM login_attempts WHERE scope = ${SCOPE} AND created_at > now() - interval '15 minutes'
  `;
  return Number(row.by_mobile) >= MAX_PER_MOBILE || Number(row.by_ip) >= MAX_PER_IP;
}

export async function recordViewerAttempt(mobile: string, ip: string) {
  await db()`INSERT INTO login_attempts (scope, username, ip, success) VALUES (${SCOPE}, ${mobile}, ${ip}, FALSE)`;
}
