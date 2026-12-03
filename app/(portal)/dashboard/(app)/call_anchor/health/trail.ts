const BASE = "/dashboard/call_anchor/health";

const FLEET_LABELS: Record<string, string> = {
  overview: "Overview",
  clients: "Clients",
  licenses: "Licenses",
  devices: "Devices",
  seats: "Seats",
  settings: "Settings",
  exports: "Exports",
  find: "Find by ID",
  items: "Calls & logs",
  issues: "Issues",
  calls: "Calls",
};

// Where you are, from the URL: Client health › Overview › <client> › Licenses › Phone …1234, and so
// on. Every step but the last opens that level (owner, 2026-11-13). Names come from the layout: client
// names, and each license's last four digits. `back` is the items list a call was opened from.
export type Crumb = { label: string; href?: string };
export function trailFor(pathname: string, back: string | null, clients: Record<string, string>, phones: Record<string, string>): Crumb[] {
  if (!pathname.startsWith(BASE)) return [];
  const segs = pathname.slice(BASE.length).split("/").filter(Boolean).map(decodeURIComponent);
  const crumbs: Crumb[] = [{ label: "Client health", href: BASE }];
  const backTo = back && back.startsWith(`${BASE}/`) && back.includes("/items?") ? back : null;

  if (segs[0] === "clients" && segs[1]) {
    const root = `${BASE}/clients/${encodeURIComponent(segs[1])}`;
    crumbs.push({ label: "Clients", href: `${BASE}/clients` }, { label: clients[segs[1]] ?? "Client", href: root });
    const [, , view, id] = segs;
    if (view === "licenses") {
      crumbs.push({ label: "Licenses", href: `${root}/licenses` });
      if (id) crumbs.push({ label: `Phone ${phones[id] ?? id}` });
    } else if (view === "seats") crumbs.push({ label: "Seats" });
    else if (view === "devices") crumbs.push({ label: "Devices" });
    else if (view === "items") crumbs.push({ label: "Calls & logs" });
    else if (view === "calls") {
      crumbs.push({ label: "Calls & logs", href: backTo ?? `${root}/items?kind=calls&stage=all` });
      if (id) crumbs.push({ label: `Call ${id}` });
    } else if (view === "issues") {
      crumbs.push({ label: "Issues", href: `${root}/issues` });
      if (id) crumbs.push({ label: "Issue" });
    } else crumbs.push({ label: "Overview" });
  } else {
    const [view, id] = segs;
    crumbs.push({ label: FLEET_LABELS[view ?? ""] ?? "Overview", href: view && id ? `${BASE}/${view === "calls" ? "items?kind=calls&stage=all" : view}` : undefined });
    if (id) crumbs.push({ label: view === "calls" ? `Call ${id}` : view === "issues" ? "Issue" : id });
  }
  const last = crumbs.length - 1;
  crumbs[last] = { label: crumbs[last].label };
  return crumbs;
}

