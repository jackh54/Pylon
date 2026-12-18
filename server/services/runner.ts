import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { createDb, type Database } from "../db";
import { channels, dailyStats, events, heartbeats, incidentComponents, incidentUpdates, incidents, maintenances, monitorChannels, monitors, statusPages, type DayAcc, type Monitor, type MonitorStatus, type RunnerState } from "../db/schema";
import { purgePageCache } from "./cache";
import { pageLinksForMonitor, type RunnerPageLink } from "./monitors";
import { newId } from "../lib/ids";
import { DAY, MINUTE, SECOND, utcDay } from "../lib/time";
import { coversComponent, isActive } from "../lib/maintenance";
import { getProbe, probeAddress, runProbe } from "../probes/registry";
import type { ProbeResult } from "../probes/types";
import type { NotificationPayload } from "../notify";
import { dispatchNotification } from "../notify/dispatch";

/**
 * Runs checks and records their results. State lives on the `monitors` row (status, snapshot and
 * `runner_state`) and every check appends a `heartbeats` row. Writers race (a push can land while
 * the watchdog fires), so each result is applied with compare-and-set on `last_checked_at` and
 * retried against the fresh row if another result got there first.
 */

export type CheckSource = "edge" | "push" | "relay" | "watchdog";

export interface HeartbeatRow {
  ts: number;
  ok: boolean;
  status: MonitorStatus;
  latency: number | null;
  message: string | null;
  data: Record<string, unknown> | null;
}

export interface HistoryBucket {
  t: number;
  checks: number;
  failures: number;
  avgLatency: number | null;
  maxLatency: number | null;
  avgPlayers: number | null;
  maxPlayers: number | null;
}

export const RAW_RETENTION_MS = 30 * DAY;
const FLUSH_EVERY_MS = 5 * MINUTE;

function freshAcc(day: string): DayAcc {
  return { day, checks: 0, failures: 0, degraded: 0, latencySum: 0, latencyMax: 0, playersPeak: 0, playersSum: 0, downtimeSec: 0 };
}

function pick(f: DayAcc) {
  return { checks: f.checks, failures: f.failures, degraded: f.degraded, latencySum: f.latencySum, latencyMax: f.latencyMax, playersPeak: f.playersPeak, playersSum: f.playersSum, downtimeSec: f.downtimeSec };
}

/** How long a push/relay monitor may stay silent before the watchdog records a failure. */
export function watchdogMs(m: Pick<Monitor, "intervalSec" | "config">): number {
  const grace = Number((m.config as { graceSec?: number }).graceSec ?? 30);
  return (m.intervalSec + grace) * SECOND;
}

/**
 * Today's rollup continues from whatever is already in daily_stats, because a flush overwrites
 * the row with the accumulator.
 */
async function initialState(db: Database, monitorId: string, now: number): Promise<RunnerState> {
  const day = utcDay(now);
  const row = await db.select().from(dailyStats).where(and(eq(dailyStats.monitorId, monitorId), eq(dailyStats.day, day))).get();
  return { consecutiveFails: 0, lastHeartbeatAt: null, lastFlushAt: now, acc: row ? { day, ...pick(row) } : freshAcc(day) };
}

export async function executeProbe(env: Env, m: Monitor): Promise<ProbeResult> {
  return runProbe(m.type, m.config, { timeoutMs: m.timeoutMs, secrets: { STEAM_API_KEY: (env as unknown as { STEAM_API_KEY?: string }).STEAM_API_KEY } });
}

/** Run an edge monitor's probe right now and record the outcome. */
export async function checkNow(env: Env, m: Monitor): Promise<{ result: ProbeResult; status: MonitorStatus }> {
  if (m.runner !== "edge") {
    return { result: { ok: m.status === "up" || m.status === "degraded", message: "Push/relay monitor – waiting for results" }, status: m.status };
  }
  const result = await executeProbe(env, m);
  const status = await recordResult(env, m, result, "edge");
  return { result, status: status ?? m.status };
}

/**
 * Apply one check result. `monitor` may be a row the caller already holds (the scheduler's claim);
 * it is re-read if another writer changed it in the meantime. Push and relay results also restart
 * the watchdog. Returns null for a monitor that no longer exists.
 */
export async function recordResult(env: Env, monitor: Monitor | string, result: ProbeResult, source: CheckSource): Promise<MonitorStatus | null> {
  const db = createDb(env.DB);
  let m: Monitor | undefined = typeof monitor === "string" ? undefined : monitor;
  const id = typeof monitor === "string" ? monitor : monitor.id;
  if (!result.ok && !result.skip) {
    // a failure inside a maintenance window is expected: no downtime, incident or alert
    const window = await maintenanceFor(db, id, Date.now()).catch((e: unknown) => { console.error(`[monitor ${id}] maintenance lookup failed`, e); return null; });
    if (window) result = { ok: false, skip: true, message: `In maintenance (${window}): ${result.error ?? result.message ?? "check failed"}` };
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    // back off with jitter so a burst of writers for one monitor spreads out instead of colliding again
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * Math.min(attempt, 6)));
    m ??= await db.select().from(monitors).where(eq(monitors.id, id)).get();
    if (!m) return null;
    if (!m.enabled) return m.status;
    // a watchdog failure only means "nothing arrived since the claim"; if anything was recorded in
    // the meantime it no longer applies
    if (attempt > 0 && source === "watchdog") return m.status;
    const status = await tryRecord(env, db, m, result, source);
    if (status) return status;
    m = undefined;
  }
  console.error(`[monitor ${id}] gave up recording a ${source} result after repeated write conflicts`);
  return null;
}

/** One compare-and-set attempt; null when another writer updated the monitor first. */
async function tryRecord(env: Env, db: Database, m: Monitor, result: ProbeResult, source: CheckSource): Promise<MonitorStatus | null> {
  const now = Date.now();
  const state: RunnerState = m.runnerState ? structuredClone(m.runnerState) : await initialState(db, m.id, now);
  const fromOutside = source === "push" || source === "relay";
  if (fromOutside) state.lastHeartbeatAt = now;
  // enabled is part of the guard so a pause that lands while a probe runs is not overwritten
  const guard = and(eq(monitors.id, m.id), eq(monitors.enabled, true), m.lastCheckedAt === null ? isNull(monitors.lastCheckedAt) : eq(monitors.lastCheckedAt, m.lastCheckedAt));
  const schedule = fromOutside ? { nextCheckAt: now + watchdogMs(m) } : {};

  // No verdict (a third party rate-limited or failed us): keep the current status and leave
  // uptime untouched, but record that we tried.
  if (result.skip) {
    const res = await db.update(monitors).set({ lastCheckedAt: now, lastMessage: (result.message ?? "No verdict").slice(0, 500), runnerState: state, ...schedule }).where(guard).run();
    if (!res.meta.changes) return null;
    console.log(`[monitor ${m.id}] skipped (${source}): ${result.message ?? ""}`);
    return m.status;
  }

  const prevStatus = m.status;
  const elapsedSec = m.lastCheckedAt ? Math.min((now - m.lastCheckedAt) / SECOND, m.intervalSec * 2) : m.intervalSec;

  // --- state machine
  let next: MonitorStatus;
  if (result.ok) {
    state.consecutiveFails = 0;
    next = m.degradedLatencyMs && result.latencyMs !== undefined && result.latencyMs > m.degradedLatencyMs ? "degraded" : "up";
  } else {
    state.consecutiveFails += 1;
    next = state.consecutiveFails >= Math.max(1, m.retries) || prevStatus === "down" ? "down" : (prevStatus === "pending" || prevStatus === "paused" ? "pending" : prevStatus);
  }

  // --- day accumulator
  const today = utcDay(now);
  const flushes: DayAcc[] = [];
  if (state.acc.day !== today) { flushes.push(state.acc); state.acc = freshAcc(today); }
  const acc = state.acc;
  acc.checks += 1;
  if (!result.ok) acc.failures += 1;
  if (next === "degraded") acc.degraded += 1;
  if (result.ok && result.latencyMs !== undefined) { acc.latencySum += result.latencyMs; acc.latencyMax = Math.max(acc.latencyMax, result.latencyMs); }
  const players = typeof result.data?.players === "number" ? result.data.players : null;
  if (players !== null) { acc.playersSum += players; acc.playersPeak = Math.max(acc.playersPeak, players); }
  if (next === "down") acc.downtimeSec += Math.round(elapsedSec);

  const changed = next !== prevStatus;
  const shouldFlush = changed || flushes.length > 0 || now - state.lastFlushAt >= FLUSH_EVERY_MS;
  if (shouldFlush) { flushes.push(acc); state.lastFlushAt = now; }

  const message = result.ok ? result.message ?? null : result.error ?? result.message ?? "Check failed";
  const snapshot: Record<string, unknown> = { ...(result.data ?? {}) };
  const res = await db.update(monitors).set({
    status: next,
    lastCheckedAt: now,
    lastLatencyMs: result.latencyMs ?? null,
    lastMessage: message?.slice(0, 500) ?? null,
    lastData: snapshot,
    runnerState: state,
    ...(changed ? { lastChangedAt: now } : {}),
    ...schedule,
  }).where(guard).run();
  if (!res.meta.changes) return null;

  // --- raw heartbeat, rollups and the transition event
  const statements = [
    db.insert(heartbeats).values({ monitorId: m.id, ts: now, ok: !!result.ok, status: next, latency: result.latencyMs ?? null, message: message?.slice(0, 500) ?? null, data: result.data ?? null }).onConflictDoNothing(),
    ...flushes.map((f) => db.insert(dailyStats).values({ monitorId: m.id, day: f.day, ...pick(f) }).onConflictDoUpdate({
      target: [dailyStats.monitorId, dailyStats.day],
      set: pick(f),
    })),
    ...(changed && prevStatus !== "paused" ? [db.insert(events).values({ id: newId("evt"), monitorId: m.id, fromStatus: prevStatus, toStatus: next, message: message?.slice(0, 500) ?? null })] : []),
  ];
  try {
    await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
  } catch (e) {
    console.error(`[monitor ${m.id}] D1 write failed`, e);
  }

  // --- transitions: purge cached pages, incidents + notifications
  if (changed) {
    const pages = await pageLinksForMonitor(db, m.id).catch(() => [] as RunnerPageLink[]);
    if (pages.length) {
      try {
        const pageRows = await db.select({ slug: statusPages.slug, customDomain: statusPages.customDomain }).from(statusPages).where(inArray(statusPages.id, pages.map((p) => p.pageId))).all();
        await Promise.allSettled(pageRows.map((p) => purgePageCache(env, p)));
      } catch { /* best effort */ }
    }
    if (isAlertable(prevStatus, next)) {
      await Promise.allSettled([
        handleAutoIncidents(db, m, pages, next, message),
        notify(env, db, m, prevStatus, next, result, message),
      ]);
    }
  }
  return next;
}

/** Title of a maintenance window covering this monitor right now, on any page it is shown on. */
async function maintenanceFor(db: Database, monitorId: string, now: number): Promise<string | null> {
  const links = await pageLinksForMonitor(db, monitorId);
  if (!links.length) return null;
  const rows = await db.select().from(maintenances).where(and(inArray(maintenances.pageId, [...new Set(links.map((l) => l.pageId))]), lte(maintenances.startsAt, now))).all();
  for (const w of rows) {
    if (!isActive(w, now)) continue;
    if (links.some((l) => l.pageId === w.pageId && coversComponent(w.componentIds, l.componentId))) return w.title;
  }
  return null;
}

function isAlertable(from: MonitorStatus, to: MonitorStatus): boolean {
  if (from === "pending" && (to === "up" || to === "degraded")) return false; // first successful check
  if (from === "paused") return false;
  return from !== to;
}

async function handleAutoIncidents(db: Database, m: Monitor, pages: RunnerPageLink[], to: MonitorStatus, message: string | null): Promise<void> {
  const now = Date.now();
  if (to === "down") {
    for (const link of pages.filter((p) => p.autoIncidents)) {
      const open = await db.select({ id: incidents.id }).from(incidents)
        .where(and(eq(incidents.monitorId, m.id), eq(incidents.pageId, link.pageId), eq(incidents.auto, true), isNull(incidents.resolvedAt))).get();
      if (open) continue;
      const id = newId("inc");
      await db.batch([
        db.insert(incidents).values({ id, orgId: m.orgId, pageId: link.pageId, title: `${m.name} is down`, status: "investigating", impact: "major", auto: true, monitorId: m.id, startedAt: now }),
        db.insert(incidentUpdates).values({ id: newId("upd"), incidentId: id, status: "investigating", body: `Automated monitoring detected an outage${message ? `: ${message}` : "."}` }),
        db.insert(incidentComponents).values({ incidentId: id, componentId: link.componentId }),
      ]);
    }
  } else if (to === "up" || to === "degraded") {
    const open = await db.select({ id: incidents.id }).from(incidents)
      .where(and(eq(incidents.monitorId, m.id), eq(incidents.auto, true), isNull(incidents.resolvedAt))).all();
    for (const inc of open) {
      await db.batch([
        db.update(incidents).set({ status: "resolved", resolvedAt: now, updatedAt: now }).where(eq(incidents.id, inc.id)),
        db.insert(incidentUpdates).values({ id: newId("upd"), incidentId: inc.id, status: "resolved", body: "Monitoring confirms the service has recovered." }),
      ]);
    }
  }
}

async function notify(env: Env, db: Database, m: Monitor, from: MonitorStatus, to: MonitorStatus, result: ProbeResult, message: string | null): Promise<void> {
  const rows = await db.select({ channel: channels }).from(channels)
    .leftJoin(monitorChannels, and(eq(monitorChannels.channelId, channels.id), eq(monitorChannels.monitorId, m.id)))
    .where(and(eq(channels.orgId, m.orgId), eq(channels.enabled, true), or(eq(channels.isDefault, true), sql`${monitorChannels.monitorId} IS NOT NULL`)))
    .all();
  if (!rows.length) return;
  const appUrl = env.APP_URL.replace(/\/$/, "");
  const payload: NotificationPayload = {
    event: "monitor.status_changed",
    monitor: { id: m.id, name: m.name, type: getProbe(m.type)?.name ?? m.type, address: probeAddress(m.type, m.config), url: `${appUrl}/app/monitors/${m.id}` },
    from, to,
    message: message ?? undefined,
    latencyMs: result.latencyMs,
    data: result.data,
    at: Date.now(),
    appName: "Pylon",
  };
  const seen = new Set<string>();
  await Promise.allSettled(rows.map(async ({ channel }) => {
    if (seen.has(channel.id)) return;
    seen.add(channel.id);
    try { await dispatchNotification(env, channel, payload); }
    catch (e) { console.error(`[notify ${channel.id}] failed`, e); }
  }));
}

/* ---------------------------------------------------------------- history */

/** Raw heartbeats, newest first. */
export async function monitorHistory(db: Database, monitorId: string, opts: { sinceMs?: number; limit?: number } = {}): Promise<HeartbeatRow[]> {
  const since = opts.sinceMs ?? Date.now() - DAY;
  const limit = Math.min(opts.limit ?? 200, 2000);
  const rows = await db.select().from(heartbeats)
    .where(and(eq(heartbeats.monitorId, monitorId), gte(heartbeats.ts, since)))
    .orderBy(desc(heartbeats.ts)).limit(limit).all();
  return rows.map((r) => ({ ts: r.ts, ok: r.ok, status: r.status, latency: r.latency, message: r.message, data: r.data ?? null }));
}

/** Time-bucketed aggregates for charts. */
export async function monitorBuckets(db: Database, monitorId: string, opts: { sinceMs: number; bucketMs: number }): Promise<HistoryBucket[]> {
  const b = Math.max(1, Math.round(opts.bucketMs));
  return db.all<HistoryBucket>(sql`
    SELECT CAST(ts / ${b} AS INTEGER) * ${b} AS t,
           COUNT(*) AS checks,
           SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures,
           AVG(CASE WHEN ok = 1 THEN latency END) AS avgLatency,
           MAX(CASE WHEN ok = 1 THEN latency END) AS maxLatency,
           AVG(json_extract(data, '$.players')) AS avgPlayers,
           MAX(json_extract(data, '$.players')) AS maxPlayers
    FROM heartbeats WHERE monitor_id = ${monitorId} AND ts >= ${opts.sinceMs}
    GROUP BY t ORDER BY t ASC`);
}

/**
 * Erase recorded failures for one UTC day: used when an outage was not the monitored service's
 * fault (a false alarm). Checks still count, so uptime for that day becomes 100%.
 */
export async function forgetDay(db: Database, monitorId: string, day: string): Promise<{ checks: number; failures: number }> {
  const start = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(start)) throw new Error(`Invalid day "${day}"`);
  // read right before writing so a check that just landed is not rolled back
  const m = await db.select().from(monitors).where(eq(monitors.id, monitorId)).get();
  if (!m) throw new Error("Monitor not found");
  await db.delete(heartbeats).where(and(eq(heartbeats.monitorId, m.id), eq(heartbeats.ok, false), gte(heartbeats.ts, start), lt(heartbeats.ts, start + DAY)));

  const state = m.runnerState;
  if (state && state.acc.day === day) {
    state.acc.failures = 0;
    state.acc.degraded = 0;
    state.acc.downtimeSec = 0;
    state.consecutiveFails = 0;
    await db.batch([
      db.update(monitors).set({ runnerState: state }).where(eq(monitors.id, m.id)),
      db.insert(dailyStats).values({ monitorId: m.id, day, ...pick(state.acc) })
        .onConflictDoUpdate({ target: [dailyStats.monitorId, dailyStats.day], set: pick(state.acc) }),
    ]);
    return { checks: state.acc.checks, failures: 0 };
  }
  await db.update(dailyStats).set({ failures: 0, degraded: 0, downtimeSec: 0 })
    .where(and(eq(dailyStats.monitorId, m.id), eq(dailyStats.day, day)));
  const row = await db.select().from(dailyStats).where(and(eq(dailyStats.monitorId, m.id), eq(dailyStats.day, day))).get();
  return { checks: row?.checks ?? 0, failures: 0 };
}
