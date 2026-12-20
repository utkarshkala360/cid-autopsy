"use client";

import { useState } from "react";
import { primaryButtonClass } from "@/components/ui";

const OPTIONS = [
  { part: "calls", label: "Download call records", other: "synced records" },
  { part: "synced", label: "Download synced records", other: "call records" },
] as const;

// The Calls & synced records downloads (owner, 2026-12-20): one button per sheet, each with a box to
// take the other sheet too (then both come as one .zip). Each reads every record live from
// CallAnchor, which can take a minute for a busy client, so the button says so and an error is
// shown here instead of being saved as a file. The sheets carry recording links, hence the warning.
export function DownloadButtons({ href }: { href: string }) {
  const [also, setAlso] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function download(part: string) {
    setBusy(part);
    setError(null);
    try {
      const response = await fetch(`${href}&part=${also[part] ? "both" : part}`, { cache: "no-store" });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `The download failed (HTTP ${response.status}).`);
      }
      const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? `export-${part}`;
      const url = URL.createObjectURL(await response.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The download failed.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-4">
        {OPTIONS.map((o) => (
          <div key={o.part} className="flex flex-col items-end gap-1">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => download(o.part)}
              className={`${primaryButtonClass} disabled:cursor-wait disabled:opacity-60`}
            >
              {busy === o.part ? "Preparing…" : o.label}
            </button>
            <label className="flex items-center gap-1.5 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={!!also[o.part]}
                disabled={busy !== null}
                onChange={(e) => setAlso((a) => ({ ...a, [o.part]: e.target.checked }))}
                className="rounded border-slate-300"
              />
              Also download {o.other} (.zip)
            </label>
          </div>
        ))}
      </div>
      {busy && (
        <div className="max-w-xl rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <p className="font-medium">Reading every record from CallAnchor. A busy client can take a minute or two.</p>
          <p className="mt-1">
            This file holds customer phone numbers and links to call recordings. Use them only for this client&apos;s work, don&apos;t
            forward or post them, and delete the file when you&apos;re done.
          </p>
        </div>
      )}
      {error && <p className="max-w-xl text-right text-xs text-red-600">{error}</p>}
    </div>
  );
}
