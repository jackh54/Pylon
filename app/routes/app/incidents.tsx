import { Form, Link } from "react-router";
import { and, desc, eq, inArray } from "drizzle-orm";
import { CalendarClock, Plus, Siren } from "lucide-react";
import type { Route } from "./+types/incidents";
import { Badge, EmptyState, PageHeader, Table, Td, Th, toneFor } from "~/components/ui";
import { formatDate, relativeTime } from "~/lib/format";
import { getCf, getDb, requireAuth, requireRole } from "~/lib/server";
import { incidents, maintenances, statusPages } from "@server/db/schema";
import { currentWindow } from "@server/lib/maintenance";
import { purgePageCache } from "@server/services/cache";

export const meta: Route.MetaFunction = () => [{ title: "Incidents — Pylon" }];

export async function loader({ context }: Route.LoaderArgs) {
  const auth = requireAuth(context);
  const db = getDb(context);
  const rows = await db.select({ incident: incidents, pageName: statusPages.name, pageSlug: statusPages.slug }).from(incidents).leftJoin(statusPages, eq(statusPages.id, incidents.pageId)).where(eq(incidents.orgId, auth.org.id)).orderBy(desc(incidents.startedAt)).limit(100).all();
  const now = Date.now();
  const maint = await db.select({ m: maintenances, pageName: statusPages.name }).from(maintenances).innerJoin(statusPages, eq(statusPages.id, maintenances.pageId)).where(eq(statusPages.orgId, auth.org.id)).all();
  const windows = maint.flatMap(({ m, pageName }) => {
    const w = currentWindow(m, now);
    return w ? [{ id: m.id, title: m.title, pageName, repeat: m.repeat, components: m.componentIds.length, ...w }] : [];
  }).sort((a, b) => a.startsAt - b.startsAt);
  return { now, canEdit: auth.org.role !== "viewer", maintenances: windows, incidents: rows.map((r) => ({ ...r.incident, pageName: r.pageName, pageSlug: r.pageSlug })) };
}

export async function action({ request, context }: Route.ActionArgs) {
  const auth = requireAuth(context);
  requireRole(auth, "member");
  const db = getDb(context);
  const { env, ctx } = getCf(context);
  const form = await request.formData();
  if (form.get("intent") !== "delete-maintenance") return null;
  const id = String(form.get("id") ?? "");
  const pages = await db.select({ id: statusPages.id, slug: statusPages.slug, customDomain: statusPages.customDomain }).from(statusPages).where(eq(statusPages.orgId, auth.org.id)).all();
  const row = pages.length ? await db.select().from(maintenances).where(and(eq(maintenances.id, id), inArray(maintenances.pageId, pages.map((p) => p.id)))).get() : undefined;
  if (!row) return null;
  await db.delete(maintenances).where(eq(maintenances.id, row.id));
  const page = pages.find((p) => p.id === row.pageId);
  if (page) ctx.waitUntil(purgePageCache(env, page));
  return null;
}

export default function Incidents({ loaderData }: Route.ComponentProps) {
  const { incidents: rows, maintenances: windows, now, canEdit } = loaderData;
  const open = rows.filter((r) => !r.resolvedAt);
  const closed = rows.filter((r) => r.resolvedAt);
  const list = (items: typeof rows) => (
    <Table>
      <thead><tr><Th>Incident</Th><Th className="hidden sm:table-cell">Page</Th><Th>Status</Th><Th className="hidden md:table-cell">Impact</Th><Th>Started</Th></tr></thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.id} className="hover:bg-surface-2/40">
            <Td><Link to={`/app/incidents/${i.id}`} className="font-medium hover:underline">{i.title}</Link>{i.auto && <Badge className="ml-2">auto</Badge>}</Td>
            <Td className="hidden sm:table-cell text-fg-muted">{i.pageName ?? "—"}</Td>
            <Td><Badge tone={toneFor(i.status)}>{i.status}</Badge></Td>
            <Td className="hidden md:table-cell"><Badge tone={toneFor(i.impact)}>{i.impact}</Badge></Td>
            <Td className="text-xs text-fg-muted whitespace-nowrap" ><span title={formatDate(i.startedAt)}>{relativeTime(i.startedAt, now)}</span></Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
  return (
    <>
      <PageHeader title="Incidents" description="Communicate outages and maintenance to your players." actions={canEdit && <Link to="/app/incidents/new" className="btn-primary btn-sm"><Plus className="size-4" />New incident</Link>} />
      {windows.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-2 text-sm font-medium text-fg-muted">Maintenance windows</h2>
          <Table>
            <thead><tr><Th>Window</Th><Th className="hidden sm:table-cell">Page</Th><Th>Next</Th><Th className="hidden md:table-cell">Repeats</Th>{canEdit && <Th />}</tr></thead>
            <tbody>
              {windows.map((w) => (
                <tr key={w.id}>
                  <Td><span className="inline-flex items-center gap-2 font-medium"><CalendarClock className="size-4 text-maint" />{w.title}</span>{w.startsAt <= now && <Badge tone="maint" className="ml-2">now</Badge>}<span className="ml-2 text-xs text-fg-muted">{w.components ? `${w.components} component${w.components === 1 ? "" : "s"}` : "whole page"}</span></Td>
                  <Td className="hidden sm:table-cell text-fg-muted">{w.pageName}</Td>
                  <Td className="text-xs text-fg-muted whitespace-nowrap">{formatDate(w.startsAt)} → {formatDate(w.endsAt)}</Td>
                  <Td className="hidden md:table-cell text-fg-muted">{w.repeat === "none" ? "never" : w.repeat}</Td>
                  {canEdit && <Td className="text-right"><Form method="post" onSubmit={(e) => { if (!confirm(`Delete "${w.title}"?`)) e.preventDefault(); }}><input type="hidden" name="intent" value="delete-maintenance" /><input type="hidden" name="id" value={w.id} /><button type="submit" className="btn-ghost btn-sm text-down">Delete</button></Form></Td>}
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}
      {rows.length === 0 ? <EmptyState icon={<Siren className="size-5" />} title="No incidents" description="Monitors open incidents automatically when a component goes down. You can also post manual updates or schedule maintenance." /> : (
        <div className="space-y-8">
          {open.length > 0 && <section><h2 className="mb-2 text-sm font-medium text-fg-muted">Open ({open.length})</h2>{list(open)}</section>}
          {closed.length > 0 && <section><h2 className="mb-2 text-sm font-medium text-fg-muted">Resolved</h2>{list(closed)}</section>}
        </div>
      )}
    </>
  );
}
