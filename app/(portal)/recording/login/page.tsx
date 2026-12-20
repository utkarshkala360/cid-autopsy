import type { Metadata } from "next";
import { cardClass } from "@/components/ui";
import { safeRecordingNext } from "@/lib/callanchor/recording-viewer";
import { ViewerOtpForm } from "./ViewerOtpForm";

export const metadata: Metadata = { title: "Sign in to play recordings" };

// Public: clients reach it from a recording link in an export. Signs them in to CallAnchor with
// their own mobile, then returns them to the recording.
export default async function RecordingLoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  const target = safeRecordingNext(typeof next === "string" ? next : undefined) ?? "";
  return (
    <div className="mx-auto w-full max-w-md px-4 py-16">
      <h1 className="text-xl font-semibold text-slate-900">Sign in to play recordings</h1>
      <p className="mt-1 text-sm text-slate-500">
        Use the mobile number you sign in to CallAnchor with. CallAnchor will call it with an OTP. You only need to do this
        once on this browser; other recording links will then open directly.
      </p>
      <div className={`${cardClass} mt-6 p-6`}>
        <ViewerOtpForm next={target} />
      </div>
    </div>
  );
}
