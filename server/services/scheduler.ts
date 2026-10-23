import { and, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { createDb } from "../db";
import { monitors, type Monitor } from "../db/schema";
import { SECOND } from "../lib/time";
import type { ProbeResult } from "../probes/types";
import { executeProbe, recordResult } from "./runner";

/** How often a cron invocation looks for due monitors while it is alive. */
const PASS_MS = 5 * SECOND;
/** Stop claiming new work this long after the minute started; the next invocation takes over. */
const WINDOW_MS = 50 * SECOND;
/** A Worker invocation can have six connections waiting for a response at once. */
const PROBE_CONCURRENCY = 6;

/** Seconds a push/relay monitor waits past its interval, as SQL (mirrors watchdogMs). */
const graceSql = sql`coalesce(json_extract(${monitors.config}, '$.graceSec'), 30)`;
/** Edge interval in ms with the 10 s floor the probes have always used. */
const intervalSql = sql`max(10, ${monitors.intervalSec}) * 1000`;

/**
 * Runs once a minute from the cron trigger and stays alive for most of that minute, so monitors
 * with 20 s or 30 s intervals are still checked on time. Each pass claims the monitors that are
 * due by moving their `next_check_at` forward in one UPDATE … RETURNING, which also keeps two
 * overlapping invocations from running the same check.
 */
export async function runSchedule(env: Env, scheduledTime: number): Promise<{ checks: number; missed: number }> {
  const db = createDb(env.DB);
  const stopAt = scheduledTime + WINDOW_MS;
  const running = new Map<string, Promise<void>>();
  const work: Promise<unknown>[] = [];
  const limit = semaphore(PROBE_CONCURRENCY);
  let checks = 0;
  let missed = 0;

  try {
    // push/relay monitors that have never been watched (new, or just migrated) start their grace period now
    await db.update(monitors).set({ nextCheckAt: sql`${Date.now()} + (${monitors.intervalSec} + ${graceSql}) * 1000` })
      .where(and(eq(monitors.enabled, true), ne(monitors.runner, "edge"), isNull(monitors.nextCheckAt)));
  } catch (e) {
    console.error("[scheduler] could not start watchdogs", e);
  }

  try {
    for (;;) {
      await pass(Date.now());
      if (Date.now() + PASS_MS >= stopAt) break;
      await new Promise((resolve) => setTimeout(resolve, PASS_MS));
    }
  } finally {
    // claimed checks already had their slot moved forward, so they must finish even if a pass failed
    await Promise.allSettled(work);
  }
  return { checks, missed };

  async function pass(now: number): Promise<void> {
    // the next slot keeps the cadence (due + interval) unless the monitor fell behind
    let claimed;
    try {
      claimed = await db.batch([
      db.update(monitors)
        .set({ nextCheckAt: sql`CASE WHEN ${monitors.nextCheckAt} IS NOT NULL AND ${monitors.nextCheckAt} + ${intervalSql} > ${now} THEN ${monitors.nextCheckAt} + ${intervalSql} ELSE ${now} + ${intervalSql} END` })
        .where(and(eq(monitors.enabled, true), eq(monitors.runner, "edge"), or(isNull(monitors.nextCheckAt), lte(monitors.nextCheckAt, now))))
        .returning(),
      db.update(monitors)
        .set({ nextCheckAt: sql`${now} + ${monitors.intervalSec} * 1000` })
        .where(and(eq(monitors.enabled, true), ne(monitors.runner, "edge"), lte(monitors.nextCheckAt, now)))
        .returning(),
      ]);
    } catch (e) {
      // a D1 hiccup costs this pass only; the next one picks up whatever is still due
      console.error("[scheduler] claim failed", e);
      return;
    }
    const [due, silent] = claimed;

    for (const m of due) {
      // a slow probe from an earlier pass is still going: let this slot go rather than run it twice
      if (running.has(m.id)) continue;
      const p = limit(() => runCheck(env, m)).finally(() => running.delete(m.id));
      running.set(m.id, p);
      work.push(p);
      checks++;
    }
    for (const m of silent) {
      work.push(recordMissedHeartbeat(env, m));
      missed++;
    }
  }
}

/** The Worker ran out of outbound requests (Workers Free allows 50 per invocation): not the server's fault. */
const OUT_OF_BUDGET = /too many subrequests/i;

async function runCheck(env: Env, m: Monitor): Promise<void> {
  try {
    let result: ProbeResult = await executeProbe(env, m).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    if (!result.ok && OUT_OF_BUDGET.test(`${result.error ?? ""} ${result.message ?? ""}`)) {
      result = { ok: false, skip: true, message: "Skipped: this Cloudflare plan's per-minute request budget is used up" };
    }
    await recordResult(env, m, result, "edge");
  } catch (e) {
    console.error(`[monitor ${m.id}] check failed`, e);
  }
}

async function recordMissedHeartbeat(env: Env, m: Monitor): Promise<void> {
  const last = m.runnerState?.lastHeartbeatAt ?? null;
  const waited = last ? Math.round((Date.now() - last) / SECOND) : null;
  try {
    await recordResult(env, m, { ok: false, error: waited === null ? "No heartbeat received yet" : `No heartbeat for ${waited}s (expected every ${m.intervalSec}s)` }, "watchdog");
  } catch (e) {
    console.error(`[monitor ${m.id}] watchdog failed`, e);
  }
}

function semaphore(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}
