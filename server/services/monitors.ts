import { eq, inArray } from "drizzle-orm";
import type { Database } from "../db";
import { monitors, pageComponents, statusPages, type Monitor } from "../db/schema";
import { watchdogMs } from "./runner";

export interface RunnerPageLink { pageId: string; componentId: string; autoIncidents: boolean }

export async function pageLinksForMonitor(db: Database, monitorId: string): Promise<RunnerPageLink[]> {
  const rows = await db
    .select({ pageId: pageComponents.pageId, componentId: pageComponents.id, published: statusPages.published })
    .from(pageComponents)
    .innerJoin(statusPages, eq(statusPages.id, pageComponents.pageId))
    .where(eq(pageComponents.monitorId, monitorId))
    .all();
  return rows.map((r) => ({ pageId: r.pageId, componentId: r.componentId, autoIncidents: true }));
}

/**
 * Reschedule a monitor after it was created, edited or resumed: edge monitors are checked on the
 * scheduler's next pass, push/relay monitors get a full grace period before the watchdog fires.
 * Paused monitors are simply skipped by the scheduler.
 */
export async function syncMonitor(_env: Env, db: Database, monitorId: string): Promise<void> {
  const m = await db.select().from(monitors).where(eq(monitors.id, monitorId)).get();
  if (!m || !m.enabled) return;
  const now = Date.now();
  await db.update(monitors).set({ nextCheckAt: m.runner === "edge" ? now : now + watchdogMs(m) }).where(eq(monitors.id, m.id));
}

export async function deleteMonitor(_env: Env, db: Database, monitorId: string): Promise<void> {
  // heartbeats, daily stats and events cascade
  await db.delete(monitors).where(eq(monitors.id, monitorId));
}

export async function monitorsByIds(db: Database, ids: string[]): Promise<Monitor[]> {
  if (!ids.length) return [];
  return db.select().from(monitors).where(inArray(monitors.id, ids)).all();
}
