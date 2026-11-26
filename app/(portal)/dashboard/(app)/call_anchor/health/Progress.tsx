"use client";

import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";

const BASE = "/dashboard/call_anchor/health";
const API = `${BASE}/pull`;
// How often the browser checks on a running pull.
const POLL_MS = 3_000;
// A scope pulled this recently isn't asked for again on the next page (owner, 2026-11-13: changing
// pages shouldn't start a pull each time). Kept in session storage, so a reload remembers it too;
// the server separately skips streams pulled in the last 30 minutes (owner, 2026-11-23: once in 30
// minutes or on Refresh).
const COOLDOWN_MS = 30 * 60 * 1000;
const DONE_KEY = "ca-health-pulled";
const readDone = (): Record<string, number> => {
  try {
    return JSON.parse(sessionStorage.getItem(DONE_KEY) ?? "{}");
  } catch {
    return {};
  }
};
const markDone = (scope: string) => {
  try {
    sessionStorage.setItem(DONE_KEY, JSON.stringify({ ...readDone(), [scope]: Date.now() }));
  } catch {
    // Private mode or storage off: the in-memory record still covers this tab.
  }
};

type Failure = { label: string; error: string };
type Status = { scope: string; running: boolean; startedAt: string; finishedAt: string | null; total: number; done: number; current: string | null; failures: Failure[]; pulledAt: string | null };
type PullState =
  | { phase: "idle" }
  | { phase: "pulling"; done: number; total: number; current: string | null; failures: Failure[] }
  | { phase: "finished"; total: number; failures: Failure[]; seconds: number };

// The pull runs on the server, after the request that started it (owner, 2026-11-13: in the
// background, so changing tabs never waits on it). The browser only asks for it and follows it with
// plain fetches, outside the router, so it carries on across page changes in this tab.
const job = {
  state: { phase: "idle" } as PullState,
  following: false,
  asked: new Map<string, number>(),
  // When the data on screen was pulled, per scope (null: never). Known from the server's job record.
  pulledAt: new Map<string, string | null>(),
  // A pull has ended and the page is being fetched again: what's on screen is still the old data.
  applying: false,
  // Bumped on every change, as the snapshot components re-render on.
  rev: 0,
  listeners: new Set<() => void>(),
  notify() {
    this.rev++;
    for (const l of this.listeners) l();
  },
  set(next: PullState) {
    this.state = next;
    this.notify();
  },
};
// What a status says about when a scope's data is from.
const learn = (scope: string, status: Status | null) => {
  job.pulledAt.set(scope, status?.pulledAt ?? null);
  job.notify();
};
const useJob = () => useSyncExternalStore(subscribe, () => job.rev, () => job.rev);
const subscribe = (l: () => void) => {
  job.listeners.add(l);
  return () => job.listeners.delete(l);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const query = (clientId: string | null) => (clientId ? `?client=${encodeURIComponent(clientId)}` : "");

async function follow(clientId: string | null, refresh: Refresh) {
  if (job.following) return;
  job.following = true;
  try {
    for (;;) {
      await sleep(POLL_MS);
      const res = await fetch(`${API}${query(clientId)}`, { cache: "no-store" });
      if (!res.ok) break;
      const { status } = (await res.json()) as { status: Status | null };
      if (!status) break;
      if (status.running) {
        learn(clientId ?? "fleet", status);
        // The page shows the new data once the pull ends: the server recomputes pages only then, so
        // refreshing while it runs would show the same numbers (owner, 2026-11-23).
        job.set({ phase: "pulling", done: status.done, total: status.total, current: status.current, failures: status.failures });
        continue;
      }
      const seconds = status.finishedAt ? Math.round((Date.parse(status.finishedAt) - Date.parse(status.startedAt)) / 1000) : 0;
      job.set({ phase: "finished", total: status.total, failures: status.failures, seconds });
      markDone(status.scope);
      // The page now fetches the new data; until it arrives, what's on screen is the old (owner,
      // 2026-11-25). The time it's from moves on only once the new page is shown (see `refresh`).
      if (status.done > 0) apply(refresh, clientId ?? "fleet", status.pulledAt);
      else learn(clientId ?? "fleet", status);
      break;
    }
  } catch {
    job.set({ phase: "idle" });
  } finally {
    job.following = false;
  }
}

type StartState = "started" | "running" | "nothing" | "cooldown";
// Every server checks for new data at most 3 s apart (VERSION_CHECK_MS in lib/callanchor/health.ts),
// so the page is fetched again just after that, and the server answers with the new numbers.
const APPLY_DELAY_MS = 3_500;
type Refresh = (then?: () => void) => void;
function apply(refresh: Refresh, scope: string, pulledAt: string | null) {
  job.applying = true;
  job.notify();
  setTimeout(
    () =>
      refresh(() => {
        job.applying = false;
        job.pulledAt.set(scope, pulledAt);
        // A fleet pull covers every client.
        if (scope === "fleet" && pulledAt) for (const [s, at] of job.pulledAt) if (!at || at < pulledAt) job.pulledAt.set(s, pulledAt);
        job.notify();
      }),
    APPLY_DELAY_MS,
  );
}

// router.refresh inside a transition: the old page stays up until the new one is ready, then `then`.
function useRefresh(): Refresh {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const after = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (pending || !after.current) return;
    const then = after.current;
    after.current = null;
    then();
  }, [pending]);
  return (then) => {
    if (then) after.current = then;
    startTransition(() => router.refresh());
  };
}

async function start(clientId: string | null, verifyHref: string, refresh: Refresh, force = false): Promise<StartState | null> {
  const scope = clientId ?? "fleet";
  job.asked.set(scope, Date.now());
  try {
    const url = `${API}${query(clientId)}${force ? `${clientId ? "&" : "?"}force=1` : ""}`;
    const res = await fetch(url, { method: "POST", cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { verify?: true; state?: StartState; status?: Status | null };
    if (body.verify) {
      window.location.assign(verifyHref);
      return null;
    }
    if (body.state === "nothing" || body.state === "cooldown") {
      markDone(scope);
      if (force) refresh(() => learn(scope, body.status ?? null));
      else learn(scope, body.status ?? null);
      return body.state;
    }
    if (body.status) learn(scope, body.status);
    if (body.status?.running) job.set({ phase: "pulling", done: body.status.done, total: body.status.total, current: body.status.current, failures: body.status.failures });
    void follow(clientId, refresh);
    return body.state ?? null;
  } catch {
    // Offline or the server restarted: the next page asks again.
    job.asked.delete(scope);
    return null;
  }
}

// The scope of the page open now: a client's pages pull that client, the rest the whole fleet.
function usePullScope() {
  const pathname = usePathname();
  const clientId = pathname.startsWith(`${BASE}/clients/`) ? decodeURIComponent(pathname.split("/")[5] ?? "") || null : null;
  return { clientId, scope: clientId ?? "fleet" };
}

// Manual refresh, top right of the health bar (owner, 2026-11-13): pulls now instead of waiting for
// the 30-minute auto-sync, then can't be clicked again for 30 seconds. The server enforces the same.
const MANUAL_COOLDOWN_MS = 30_000;
// When this tab last clicked it, kept across page changes; a reload forgets it, and the server's
// own 30-second check still holds.
let lastManualAt = 0;
export function RefreshButton({ verifyHref }: { verifyHref: string }) {
  const refresh = useRefresh();
  const { clientId } = usePullScope();
  useJob();
  const state = job.state;
  const [lastAt, setLastAt] = useState(() => lastManualAt);
  const [now, setNow] = useState(() => lastManualAt);
  const [note, setNote] = useState<string | null>(null);

  const waitMs = Math.max(0, lastAt + MANUAL_COOLDOWN_MS - now);
  useEffect(() => {
    if (waitMs <= 0) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [waitMs]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(t);
  }, [note]);

  const pulling = state.phase === "pulling" || job.applying;
  const disabled = pulling || waitMs > 0;
  const click = async () => {
    const at = Date.now();
    lastManualAt = at;
    setLastAt(at);
    setNow(at);
    const result = await start(clientId, verifyHref, refresh, true);
    if (result === "nothing") setNote("Already up to date");
    else if (result === "cooldown") setNote("Pulled under 30 s ago");
    else if (result === "running") setNote("A pull is already running");
  };
  const seconds = Math.ceil(waitMs / 1000);
  return (
    <span className="flex shrink-0 items-center gap-2">
      {note && <span role="status" className="whitespace-nowrap text-xs text-slate-500">{note}</span>}
      <button
        type="button"
        onClick={click}
        disabled={disabled}
        title={pulling ? "Pulling from CallAnchor now" : waitMs > 0 ? `Can refresh again in ${seconds}s` : "Pull new data from CallAnchor now, without waiting for the 30-minute auto-sync"}
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-400"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden className={`h-3.5 w-3.5 ${pulling ? "animate-spin" : ""}`}>
          <path fillRule="evenodd" d="M15.31 4.69a7 7 0 0 0-11.03 1.86.75.75 0 1 0 1.34.68 5.5 5.5 0 0 1 8.63-1.48l-1.5 1.5a.5.5 0 0 0 .35.85h3.65a.5.5 0 0 0 .5-.5V3.95a.5.5 0 0 0-.85-.35l-1.09 1.09ZM4.69 15.31a7 7 0 0 0 11.03-1.86.75.75 0 1 0-1.34-.68 5.5 5.5 0 0 1-8.63 1.48l1.5-1.5a.5.5 0 0 0-.35-.85H3.25a.5.5 0 0 0-.5.5v3.65c0 .45.54.67.85.35l1.09-1.09Z" clipRule="evenodd" />
        </svg>
        {pulling ? "Refreshing" : waitMs > 0 ? `Refresh in ${seconds}s` : "Refresh"}
      </button>
    </span>
  );
}

// Asks the server to pull what's new from CallAnchor and shows how far it got, small, in the corner
// (owner, 2026-11-13). Fleet pages pull every client; a client's pages pull only that client. The
// page underneath already shows the stored data and stays usable throughout.
export function PullProgress({ verifyHref }: { verifyHref: string }) {
  const refresh = useRefresh();
  const { clientId, scope } = usePullScope();
  useJob();
  const state = job.state;
  const [open, setOpen] = useState(false);
  const now = useNow();

  useEffect(() => {
    // A pull being followed carries on, whatever page it was started from; a fleet pull covers every
    // client.
    if (job.following) return;
    const stored = readDone();
    const recent = (s: string) => Date.now() - Math.max(job.asked.get(s) ?? 0, stored[s] ?? 0) < COOLDOWN_MS;
    if (recent(scope) || recent("fleet")) return;
    void start(clientId, verifyHref, refresh);
    // `refresh` is new each render; the pull is asked for once per scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, clientId, verifyHref]);

  // The "finished" note fades after a few seconds unless something failed.
  useEffect(() => {
    if (state.phase !== "finished" || state.failures.length || job.applying) return;
    const t = setTimeout(() => job.set({ phase: "idle" }), 5000);
    return () => clearTimeout(t);
  }, [state]);

  if (state.phase === "idle") return null;
  const failed = state.failures.length;
  const box = "fixed bottom-4 right-4 z-40 w-72 rounded-xl border bg-white/95 px-3 py-2 text-xs shadow-lg backdrop-blur";
  if (state.phase === "finished" && job.applying) {
    return (
      <div role="status" className={`${box} border-indigo-200 text-slate-700`}>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-indigo-500" />
          Pulled. Loading the new numbers; the page still shows the old ones.
        </span>
      </div>
    );
  }
  if (state.phase === "finished") {
    return (
      <div role="status" className={`${box} ${failed ? "border-amber-200 text-amber-900" : "border-emerald-200 text-emerald-800"}`}>
        <div className="flex items-start justify-between gap-2">
          <p>
            {failed
              ? `Pulled ${state.total} streams in ${state.seconds}s; ${failed} failed and are retried on the next pull.`
              : `Up to date: pulled ${state.total} stream${state.total === 1 ? "" : "s"} in ${state.seconds}s.`}
          </p>
          <button type="button" onClick={() => job.set({ phase: "idle" })} aria-label="Dismiss" className="text-slate-400 hover:text-slate-700">✕</button>
        </div>
        {failed > 0 && <FailureList failures={state.failures} />}
      </div>
    );
  }
  const percent = Math.round((state.done / Math.max(1, state.total)) * 100);
  return (
    <div role="status" aria-live="polite" className={`${box} border-indigo-200 text-slate-700`}>
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between gap-2 text-left">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-indigo-500" />
          Updating from CallAnchor in the background
        </span>
        <span className="font-semibold tabular-nums text-indigo-700">{percent}%</span>
      </button>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-indigo-50">
        <div className="h-1 rounded-full bg-indigo-600 transition-all duration-500" style={{ width: `${Math.max(3, percent)}%` }} />
      </div>
      <p className="mt-1.5 text-slate-600">{dataNote(job.pulledAt.get(scope), now)}</p>
      {open && (
        <p className="mt-1.5 text-slate-500">
          {state.done} of {state.total} streams{state.current ? ` · now: ${state.current}` : ""}
        </p>
      )}
      {failed > 0 && <FailureList failures={state.failures} live />}
    </div>
  );
}

// Older than the 30-minute auto-sync, data is called out as old.
const OLD_MS = COOLDOWN_MS;
// Ticks every 30 s, so "4 min ago" keeps moving.
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}
function ago(at: string, now: number) {
  const min = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}
const clock = (at: string) => new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
function dataNote(pulledAt: string | null | undefined, now: number) {
  if (pulledAt === undefined) return "The page shows the data stored before this update.";
  if (pulledAt === null) return "Nothing was pulled before: the page fills in as this finishes.";
  return `The page shows data from ${ago(pulledAt, now)} (${clock(pulledAt)}) until this finishes.`;
}

// How old the data on screen is, in the health bar beside Refresh (owner, 2026-11-25: until new data
// arrives there was no sign the page was showing old data). Grey while it's within the 30-minute
// auto-sync, amber once older or never pulled, with "updating" while a pull runs; "Loading new
// numbers" from a pull's end until the page has been fetched again.
export function DataAge() {
  const refresh = useRefresh();
  const { clientId, scope } = usePullScope();
  useJob();
  const now = useNow();

  // The time comes with every pull the page asks for; a page that didn't ask (pulled recently) reads
  // it. If it's newer than what this tab last knew, another tab or member pulled since: fetch again.
  useEffect(() => {
    let live = true;
    void fetch(`${API}${query(clientId)}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { status: Status | null } | null) => {
        if (!live || !body || job.applying) return;
        const known = job.pulledAt.get(scope);
        const at = body.status?.pulledAt ?? null;
        if (known && at && at > known && !job.following) apply(refresh, scope, at);
        else learn(scope, body.status);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // Once per scope; `refresh` is new each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, clientId]);

  const pulledAt = job.pulledAt.get(scope);
  const pulling = job.state.phase === "pulling";
  if (job.applying) {
    return <Chip tone="indigo" pulse text="Loading new numbers…" tip="A pull just finished. The page still shows the old numbers until the new ones arrive." />;
  }
  if (pulledAt === undefined) return null;
  if (pulledAt === null) {
    return <Chip tone="amber" pulse={pulling} text={pulling ? "Not pulled yet · updating" : "Not pulled yet"} tip="Nothing has been pulled from CallAnchor for this yet." />;
  }
  const old = now - Date.parse(pulledAt) >= OLD_MS;
  const tip = `Pulled from CallAnchor ${clock(pulledAt)}.${pulling ? " Updating now: the page shows this data until the update finishes." : old ? " Older than the 30-minute auto-sync; Refresh pulls now." : ""}`;
  const text = `${old ? "Data from" : "Updated"} ${ago(pulledAt, now)}${pulling ? " · updating" : ""}`;
  return <Chip tone={old ? "amber" : "slate"} pulse={pulling} text={text} tip={tip} />;
}

function Chip({ tone, text, tip, pulse = false }: { tone: "slate" | "amber" | "indigo"; text: string; tip: string; pulse?: boolean }) {
  const tones = {
    slate: "text-slate-500",
    amber: "rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-800 ring-1 ring-amber-200",
    indigo: "rounded-full bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700 ring-1 ring-indigo-200",
  };
  const dot = { slate: "bg-slate-400", amber: "bg-amber-500", indigo: "bg-indigo-500" };
  return (
    <span role="status" title={tip} className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs ${tones[tone]}`}>
      {(pulse || tone !== "slate") && <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${dot[tone]} ${pulse ? "animate-pulse" : ""}`} />}
      {text}
    </span>
  );
}

// What failed, by step: the same error grouped, with the streams it hit.
function FailureList({ failures, live = false }: { failures: Failure[]; live?: boolean }) {
  const groups = new Map<string, string[]>();
  for (const f of failures) groups.set(f.error, [...(groups.get(f.error) ?? []), f.label]);
  return (
    <details className="mt-1.5 text-xs" open={!live}>
      <summary className="cursor-pointer font-medium text-amber-800">
        {failures.length} failed{live ? " so far" : ""}: see why
      </summary>
      <ul className="mt-1 space-y-1">
        {[...groups].map(([error, labels]) => (
          <li key={error} className="rounded-md bg-white/70 px-2 py-1 text-amber-900 ring-1 ring-amber-200">
            <span className="font-mono">{error}</span>
            <span className="text-amber-700"> · {labels.length} stream{labels.length === 1 ? "" : "s"}: {labels.slice(0, 6).join(", ")}{labels.length > 6 ? `, +${labels.length - 6} more` : ""}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

// A store read can't report its steps, so this estimates: it rises quickly, then slows, and never
// claims 100% until the page arrives. `expectMs` is how long such a read usually takes.
export function EstimatedProgress({ text, expectMs = 4000 }: { text: string; expectMs?: number }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const t = setInterval(() => setElapsed(Date.now() - started), 200);
    return () => clearInterval(t);
  }, []);
  const percent = Math.min(95, Math.round(95 * (1 - Math.exp(-elapsed / expectMs))));
  return (
    <div className="mt-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-busy="true" role="status">
      <div className="flex items-center justify-between gap-3 text-sm">
        <p className="text-slate-600">{text}</p>
        <p className="font-semibold tabular-nums text-indigo-700">{percent}%</p>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-indigo-50">
        <div className="h-2 rounded-full bg-indigo-600 transition-all duration-200" style={{ width: `${Math.max(3, percent)}%` }} />
      </div>
      <p className="mt-1.5 text-xs text-slate-400">{Math.round(elapsed / 1000)}s</p>
    </div>
  );
}
