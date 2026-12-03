"use client";

import { useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";
import { inputClass, labelClass } from "@/components/ui";

// Picking a client shows its preview at once, keeping the export kind in the URL.
export function ClientPicker({ exportKey, clients, value }: { exportKey: string; clients: [string, string][]; value: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, start] = useTransition();
  return (
    <div>
      <label htmlFor="export-client" className={labelClass}>Client name</label>
      <div className="flex items-center gap-3">
        <select
          id="export-client"
          defaultValue={value ?? ""}
          onChange={(e) => {
            const params = new URLSearchParams({ export: exportKey });
            if (e.target.value) params.set("client", e.target.value);
            start(() => router.push(`${pathname}?${params}`));
          }}
          className={`${inputClass} max-w-md`}
        >
          <option value="">Select a client…</option>
          {clients.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </select>
        {pending && <span className="text-xs text-slate-500">Loading preview…</span>}
      </div>
    </div>
  );
}
