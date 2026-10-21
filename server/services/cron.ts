import { and, eq, lt } from "drizzle-orm";
import { createDb } from "../db";
import { events, dailyStats, heartbeats, monitors, orgInvites, sessions } from "../db/schema";
import { DAY, MINUTE, SECOND } from "../lib/time";
import { RAW_RETENTION_MS } from "./runner";
import { importLegacyHistory, runSchedule } from "./scheduler";
import { recheckVerifiedDomains, releaseStaleClaims, verifyPendingDomains } from "./domains";

/** Every minute: run due checks and watchdogs; every 5 minutes also activate custom domains. */
export async function runMinute(env: Env, scheduledTime: number): Promise<void> {
  const tasks: Promise<string>[] = [
    runSchedule(env, scheduledTime).then((r) => `${r.checks} checks, ${r.missed} missed heartbeats`),
    importLegacyHistory(env, scheduledTime + 40 * SECOND).then((n) => (n ? `${n} legacy checks imported` : "")),
  ];
  if (Math.floor(scheduledTime / MINUTE) % 5 === 0) {
    tasks.push(verifyPendingDomains(env, createDb(env.DB)).then((n) => (n ? `${n} custom domains activated` : "")));
  }
  const results = await Promise.allSettled(tasks);
  for (const r of results) if (r.status === "rejected") console.error("[cron]", r.reason);
  console.log(`[cron] ${results.map((r) => (r.status === "fulfilled" ? r.value : "")).filter(Boolean).join(", ")}`);
}

/** Daily: trim tables that only grow. */
export async function runRetention(env: Env): Promise<void> {
  const db = createDb(env.DB);
  const now = Date.now();
  await db.batch([
    db.delete(sessions).where(lt(sessions.expiresAt, now)),
    db.delete(orgInvites).where(lt(orgInvites.expiresAt, now)),
    db.delete(events).where(lt(events.createdAt, now - 180 * DAY)),
    db.delete(dailyStats).where(lt(dailyStats.day, new Date(now - 400 * DAY).toISOString().slice(0, 10))),
  ]);
  // per monitor, so each delete walks the (monitor_id, ts) primary key instead of scanning the
  // whole table, and D1's single writer is never held by one giant statement
  const ids = await db.select({ id: monitors.id }).from(monitors).all();
  for (let i = 0; i < ids.length; i += 25) {
    const chunk = ids.slice(i, i + 25).map(({ id }) => db.delete(heartbeats).where(and(eq(heartbeats.monitorId, id), lt(heartbeats.ts, now - RAW_RETENTION_MS))));
    await db.batch(chunk as unknown as Parameters<typeof db.batch>[0]);
  }
  const lost = await recheckVerifiedDomains(env, db);
  if (lost) console.log(`[retention] ${lost} custom domains no longer point here and were deactivated`);
  await releaseStaleClaims(db);
}
