import { DurableObject } from "cloudflare:workers";

export interface LegacyHeartbeat {
  id: number;
  ts: number;
  ok: number;
  status: string;
  latency: number | null;
  message: string | null;
  data: string | null;
}

/** Explicit RPC surface (avoids the generic Rpc typing collapsing to never). */
export interface LegacyRunnerStub {
  exportHeartbeats(limit: number): Promise<LegacyHeartbeat[]>;
  dropHeartbeats(upToId: number): Promise<void>;
  retire(): Promise<void>;
}

/**
 * Retired. Monitors are now scheduled by the cron in server/services/scheduler.ts and their
 * history lives in D1, because Durable Object duration charges for one always-scheduled object
 * per monitor were the largest cost of running Pylon. This class only remains so
 * importLegacyHistory can copy each object's stored checks into D1; a later deploy deletes it
 * with a `deleted_classes` migration.
 */
export class MonitorRunner extends DurableObject<Env> {
  private hasHeartbeats(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'heartbeats'").toArray().length > 0;
  }

  /** Oldest stored checks first. */
  async exportHeartbeats(limit: number): Promise<LegacyHeartbeat[]> {
    if (!this.hasHeartbeats()) return [];
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue> & LegacyHeartbeat>(
      "SELECT id, ts, ok, status, latency, message, data FROM heartbeats ORDER BY id LIMIT ?", Math.min(limit, 5000),
    ).toArray().map((r) => ({ id: r.id, ts: r.ts, ok: r.ok, status: r.status, latency: r.latency, message: r.message, data: r.data }));
  }

  async dropHeartbeats(upToId: number): Promise<void> {
    if (this.hasHeartbeats()) this.ctx.storage.sql.exec("DELETE FROM heartbeats WHERE id <= ?", upToId);
  }

  async retire(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Alarms scheduled before the switch fire once more and are not renewed. */
  override async alarm(): Promise<void> {}
}
