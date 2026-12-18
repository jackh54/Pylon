/* Maintenance windows, one-off or repeating. Client-safe (no server imports). */
import type { MaintenanceRepeat } from "../db/schema";

const DAY = 24 * 60 * 60 * 1000;

export const REPEAT_PERIOD_MS: Record<Exclude<MaintenanceRepeat, "none">, number> = { daily: DAY, weekly: 7 * DAY };

export interface MaintenanceWindowSource {
  startsAt: number;
  endsAt: number;
  repeat: MaintenanceRepeat;
}

/**
 * The window that is running at `now`, or else the next one to come; null once a one-off window
 * has ended. A repeating window's first occurrence is starts_at…ends_at and it then recurs every
 * period, so its length must stay under the period (checked when it is created).
 */
export function currentWindow(m: MaintenanceWindowSource, now: number): { startsAt: number; endsAt: number } | null {
  if (m.repeat === "none") return m.endsAt >= now ? { startsAt: m.startsAt, endsAt: m.endsAt } : null;
  if (now <= m.endsAt) return { startsAt: m.startsAt, endsAt: m.endsAt };
  const period = REPEAT_PERIOD_MS[m.repeat];
  let k = Math.floor((now - m.startsAt) / period);
  if (m.endsAt + k * period < now) k += 1;
  return { startsAt: m.startsAt + k * period, endsAt: m.endsAt + k * period };
}

export function isActive(m: MaintenanceWindowSource, now: number): boolean {
  const w = currentWindow(m, now);
  return !!w && w.startsAt <= now && now <= w.endsAt;
}

/** A window with no components picked covers the whole page. */
export function coversComponent(componentIds: string[], componentId: string): boolean {
  return componentIds.length === 0 || componentIds.includes(componentId);
}
