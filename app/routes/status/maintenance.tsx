import { Link, data } from "react-router";
import { and, eq, inArray } from "drizzle-orm";
import { CalendarClock } from "lucide-react";
import type { Route } from "./+types/maintenance";
import { findShellData, useStatusLayout, statusMeta } from "./_shared";
import { Badge } from "~/components/ui";
import { Markdown } from "~/lib/markdown";
import { formatDate, formatDuration } from "~/lib/format";
import { getDb } from "~/lib/server";
import { resolvePublicPage } from "~/lib/public.server";
import { maintenances, pageComponents } from "@server/db/schema";
import { toPublicMaintenance } from "@server/services/status";
import { MAINTENANCE_STATE } from "~/lib/maintenance-state";

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const ctx = await resolvePublicPage(context, request, params);
  if (ctx.gated) throw data("Not found", { status: 404 });
  const db = getDb(context);
  const row = await db.select().from(maintenances).where(and(eq(maintenances.id, params.id), eq(maintenances.pageId, ctx.page.id))).get();
  if (!row) throw data("Maintenance not found", { status: 404 });
  const names = row.componentIds.length
    ? await db.select({ name: pageComponents.name }).from(pageComponents).where(and(eq(pageComponents.pageId, ctx.page.id), inArray(pageComponents.id, row.componentIds))).all()
    : [];
  return data({ maintenance: toPublicMaintenance(row, Date.now()), components: names.map((n) => n.name) }, { headers: { "Cache-Control": ctx.page.passwordHash ? "private, no-store" : "public, max-age=0, s-maxage=20" } });
}

export const meta: Route.MetaFunction = ({ matches, loaderData }) => {
  const shell = findShellData(matches);
  if (!shell?.status || !loaderData) return [{ title: "Maintenance" }];
  const s = shell.status;
  const site = shell.canonical;
  const m = loaderData.maintenance;
  return [
    ...statusMeta(s, site, `/maintenance/${m.id}`, { title: `${m.title} — ${s.page.name} Status`, description: m.body ? m.body.slice(0, 200) : `Scheduled maintenance for ${s.page.name}.` }),
    { "script:ld+json": { "@context": "https://schema.org", "@type": "Event", name: m.title, startDate: new Date(m.startsAt).toISOString(), endDate: new Date(m.endsAt).toISOString(), eventStatus: "https://schema.org/EventScheduled", eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode", location: { "@type": "VirtualLocation", url: site }, description: m.body || undefined, organizer: { "@type": "Organization", name: s.page.name } } },
  ];
};

export default function StatusMaintenance({ loaderData }: Route.ComponentProps) {
  const { basePath } = useStatusLayout();
  const { maintenance: m, components } = loaderData;
  const st = MAINTENANCE_STATE[m.state];
  const when = m.state === "completed" ? "Window" : m.state === "in_progress" ? "Current window" : m.repeat === "none" ? "Window" : "Next window";
  return (
    <article className="space-y-6">
      <div>
        <Link to={`${basePath}/incidents`} className="text-xs text-fg-muted hover:text-fg">← History</Link>
        <h1 className="mt-2 flex items-center gap-2 text-2xl font-semibold"><CalendarClock className="size-6 text-maint" />{m.title}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          <Badge tone="maint">maintenance</Badge><Badge tone={st.tone}>{st.label}</Badge>
          {m.repeat !== "none" && <span>Repeats {m.repeat}</span>}
        </p>
      </div>
      <div className="card divide-y divide-line">
        <div className="px-5 py-4 text-sm">
          <p className="text-xs text-fg-muted">{when}</p>
          <p className="mt-1"><time dateTime={new Date(m.startsAt).toISOString()}>{formatDate(m.startsAt)}</time> → <time dateTime={new Date(m.endsAt).toISOString()}>{formatDate(m.endsAt)}</time> <span className="text-fg-muted">({formatDuration(m.endsAt - m.startsAt)})</span></p>
        </div>
        <div className="px-5 py-4 text-sm">
          <p className="text-xs text-fg-muted">Affected</p>
          <p className="mt-1">{components.length ? components.join(", ") : "All components"}</p>
        </div>
        {m.body && <div className="px-5 py-4"><Markdown text={m.body} className="prose-doc [&_p]:my-1 [&_p]:text-sm" /></div>}
      </div>
    </article>
  );
}
