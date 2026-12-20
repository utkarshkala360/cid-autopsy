"use server";

import { redirect } from "next/navigation";
import { sendOtp, verifyOtp } from "@/lib/callanchor/portal";
import { recordViewerAttempt, safeRecordingNext, saveViewer, viewerIp, viewerLimitReached } from "@/lib/callanchor/recording-viewer";
import { field } from "@/lib/form";
import type { FormState } from "@/components/form-state";

export type ViewerSendState = { error?: string; mobile?: string } | undefined;

const TOO_MANY = "Too many attempts. Try again in 15 minutes.";

export async function sendViewerOtp(_prev: ViewerSendState, formData: FormData): Promise<ViewerSendState> {
  const mobile = field(formData, "mobile").replace(/[\s-]/g, "");
  if (!/^\+[1-9]\d{9,14}$/.test(mobile)) return { error: "Enter your mobile with country code, e.g. +919876543210." };
  const ip = await viewerIp();
  if (await viewerLimitReached(mobile, ip)) return { error: TOO_MANY };

  await recordViewerAttempt(mobile, ip);
  if (!(await sendOtp(mobile))) {
    return { error: "CallAnchor couldn't place the OTP call. Use the mobile you sign in to CallAnchor with." };
  }
  return { mobile };
}

export async function verifyViewerOtp(_prev: FormState, formData: FormData): Promise<FormState> {
  const mobile = field(formData, "mobile");
  const otp = field(formData, "otp");
  const next = safeRecordingNext(field(formData, "next"));
  if (!/^\d{4,8}$/.test(otp)) return { error: "Enter the OTP from the call." };
  const ip = await viewerIp();
  if (await viewerLimitReached(mobile, ip)) return { error: TOO_MANY };

  const result = await verifyOtp(mobile, otp);
  if (!result.ok) {
    if (result.reason === "unavailable") return { error: "Couldn't reach CallAnchor. Try again." };
    await recordViewerAttempt(mobile, ip);
    return { error: "That OTP didn't work. Check it, or request a new one." };
  }

  await saveViewer(result.cookie);
  if (!next) return { success: "Signed in. Open a recording link from your sheet to play it." };
  redirect(next);
}
