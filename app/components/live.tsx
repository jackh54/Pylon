import { useEffect, useRef, useState } from "react";
import { useRevalidator } from "react-router";
import { looksLikeStaleBuild, reloadOnce } from "~/lib/stale-build";
import type { MonitorSnapshot, MonitorStatus } from "@server/db/schema";

export interface LiveUpdate {
  monitorId: string;
  status: MonitorStatus;
  latencyMs: number | null;
  message: string | null;
  data: MonitorSnapshot;
  checkedAt: number | null;
}

interface StatusJson {
  components?: { monitor: null | { id: string; status: MonitorStatus; lastCheckedAt: number | null; lastLatencyMs: number | null; lastMessage: string | null; data: MonitorSnapshot | null } }[];
}

/** status.json is edge-cached for 20 s, so polling faster than that only returns the same copy. */
const POLL_MS = 20_000;

/**
 * Keeps a status page current by polling its edge-cached status.json while the tab is visible.
 * Non-structural changes (players, latency) patch local state; a status change triggers a loader
 * revalidation so incidents and the overall banner stay exact. `known` holds the statuses the page
 * was rendered with, so a change that happened before the first poll is caught too.
 */
export function useLiveStatus(basePath: string, known: Record<string, MonitorStatus>, enabled = true) {
  const [updates, setUpdates] = useState<Record<string, LiveUpdate>>({});
  // the page was rendered moments ago, so it counts as live until a poll fails
  const [connected, setConnected] = useState(enabled);
  const revalidator = useRevalidator();
  const revalidate = useRef(() => {});
  // Background refreshes are best-effort: a dropped connection must not replace the page with an
  // error, and a refresh that fails because the app was redeployed reloads into the new build.
  revalidate.current = () => {
    Promise.resolve(revalidator.revalidate()).catch((e: unknown) => {
      if (looksLikeStaleBuild(e)) reloadOnce();
      else console.warn("[pylon] background refresh failed", e);
    });
  };
  const seen = useRef(known);
  seen.current = { ...known, ...Object.fromEntries(Object.values(updates).map((u) => [u.monitorId, u.status])) };

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let busy = false;
    let stopped = false;
    let lastPoll = Date.now();
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = stopped ? null : setTimeout(poll, POLL_MS);
    };

    // a hidden tab lets the loop lapse; becoming visible polls straight away and restarts it
    const poll = async () => {
      timer = null;
      if (stopped || busy || document.visibilityState !== "visible") return;
      busy = true;
      lastPoll = Date.now();
      try {
        const res = await fetch(`${basePath}/status.json`, { headers: { accept: "application/json" } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as StatusJson;
        const next: Record<string, LiveUpdate> = {};
        let changed = false;
        for (const c of body.components ?? []) {
          const m = c.monitor;
          if (!m) continue;
          next[m.id] = { monitorId: m.id, status: m.status, latencyMs: m.lastLatencyMs, message: m.lastMessage, data: m.data ?? {}, checkedAt: m.lastCheckedAt };
          if (seen.current[m.id] !== undefined && seen.current[m.id] !== m.status) changed = true;
        }
        if (!stopped) {
          setUpdates(next);
          setConnected(true);
          if (changed) revalidate.current();
        }
      } catch {
        if (!stopped) setConnected(false);
      } finally {
        busy = false;
      }
      schedule();
    };

    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (timer) clearTimeout(timer);
      // flicking between tabs must not turn into a request per switch
      if (Date.now() - lastPoll < 5_000) schedule();
      else void poll();
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (timer) clearTimeout(timer);
    };
  }, [basePath, enabled]);

  return { updates, connected };
}
