import { Link, data } from "react-router";
import { CalendarClock } from "lucide-react";
import type { Route } from "./+types/incidents";
import { findShellData, useStatusLayout, statusMeta } from "./_shared";
import { Badge, toneFor } from "~/components/ui";
import { formatDate } from "~/lib/format";
import { getDb } from "~/lib/server";
import { resolvePublicPage } from "~/lib/public.server";
import { MAINTENANCE_STATE } from "~/lib/maintenance-state";
import { loadIncidentsForPage, loadMaintenanceForPage } from "@server/services/status";
import { DAY } from "@server/lib/time";

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const ctx = await resolvePublicPage(context, request, params);
  if (ctx.gated) return { incidents: [], maintenance: [] };
  const db = getDb(context);
  const since = Date.now() - 90 * DAY;
  const [incidents, maintenance] = await Promise.all([
    loadIncidentsForPage(db, ctx.page.id, { sinceMs: since, limit: 200 }),
    loadMaintenanceForPage(db, ctx.page.id, { sinceMs: since }),
  ]);
  return data({ incidents, maintenance }, { headers: { "Cache-Control": ctx.page.passwordHash ? "private, no-store" : "public, max-age=0, s-maxage=20" } });
}

export const meta: Route.MetaFunction = ({ matches }) => {
  const shell = findShellData(matches);
  if (!shell?.status) return [{ title: "History" }];
  const s = shell.status;
  const site = shell.canonical;
  return [...statusMeta(s, site, "/incidents", { title: `History — ${s.page.name}`, description: `Past incidents and maintenance for ${s.page.name} over the last 90 days.` }),
    { "script:ld+json": { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Status", item: site }, { "@type": "ListItem", position: 2, name: "History", item: `${site}/incidents` }] } }];
};

type Entry =
  | { kind: "incident"; at: number; item: Route.ComponentProps["loaderData"]["incidents"][number] }
  | { kind: "maintenance"; at: number; item: Route.ComponentProps["loaderData"]["maintenance"][number] };

export default function StatusIncidents({ loaderData }: Route.ComponentProps) {
  const { basePath } = useStatusLayout();
  const ahead = loaderData.maintenance.filter((m) => m.state !== "completed").sort((a, b) => a.startsAt - b.startsAt);
  const past: Entry[] = [
    ...loaderData.incidents.map((i) => ({ kind: "incident" as const, at: i.startedAt, item: i })),
    ...loaderData.maintenance.filter((m) => m.state === "completed").map((m) => ({ kind: "maintenance" as const, at: m.startsAt, item: m })),
  ].sort((a, b) => b.at - a.at);
  const groups = new Map<string, Entry[]>();
  for (const e of past) {
    const key = new Date(e.at).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return (
    <div className="space-y-8">
      <div><Link to={basePath || "/"} className="text-xs text-fg-muted hover:text-fg">← Current status</Link><h1 className="mt-2 text-2xl font-semibold">History</h1><p className="text-sm text-fg-muted">Incidents and maintenance over the last 90 days</p></div>
      {ahead.length > 0 && (
        <section>
          <h2 className="mb-3 text-sm font-medium text-fg-muted">Scheduled maintenance</h2>
          <ul className="card divide-y divide-line">
            {ahead.map((m) => <MaintenanceRow key={m.id} m={m} basePath={basePath} />)}
          </ul>
        </section>
      )}
      {groups.size === 0 && <p className="card px-5 py-6 text-sm text-fg-muted">No incidents in the last 90 days. 🎉</p>}
      {[...groups.entries()].map(([month, items]) => (
        <section key={month}>
          <h2 className="mb-3 text-sm font-medium text-fg-muted">{month}</h2>
          <ul className="card divide-y divide-line">
            {items.map((e) => e.kind === "maintenance" ? <MaintenanceRow key={e.item.id} m={e.item} basePath={basePath} /> : (
              <li key={e.item.id} className="px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={toneFor(e.item.impact)}>{e.item.impact}</Badge>
                  <Link to={`${basePath}/incidents/${e.item.id}`} className="font-medium hover:underline">{e.item.title}</Link>
                  <Badge tone={toneFor(e.item.status)} className="ml-auto">{e.item.status}</Badge>
                </div>
                <p className="mt-1 text-xs text-fg-muted"><time dateTime={new Date(e.item.startedAt).toISOString()}>{formatDate(e.item.startedAt)}</time>{e.item.resolvedAt && <> → resolved <time dateTime={new Date(e.item.resolvedAt).toISOString()}>{formatDate(e.item.resolvedAt)}</time></>}</p>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function MaintenanceRow({ m, basePath }: { m: Route.ComponentProps["loaderData"]["maintenance"][number]; basePath: string }) {
  const st = MAINTENANCE_STATE[m.state];
  return (
    <li className="px-5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="maint">maintenance</Badge>
        <Link to={`${basePath}/maintenance/${m.id}`} className="inline-flex items-center gap-1.5 font-medium hover:underline"><CalendarClock className="size-4 text-maint" />{m.title}</Link>
        <Badge tone={st.tone} className="ml-auto">{st.label}</Badge>
      </div>
      <p className="mt-1 text-xs text-fg-muted"><time dateTime={new Date(m.startsAt).toISOString()}>{formatDate(m.startsAt)}</time> → <time dateTime={new Date(m.endsAt).toISOString()}>{formatDate(m.endsAt)}</time>{m.repeat !== "none" && <> · repeats {m.repeat}</>}</p>
    </li>
  );
}
