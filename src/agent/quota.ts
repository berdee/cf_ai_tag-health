import { DurableObject } from "cloudflare:workers";
import { HOUR_MS, rollingWindow } from "../shared/rate-limit";

/**
 * Audit budgets shared by all SiteAgents (one instance, "global"): a daily
 * cap across all sites (the fixture is exempt) and a per-client hourly limit
 * across all sites (clients are truncated IP hashes; raw IPs are never stored).
 */
export class AuditQuota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, count INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS client_audits (client TEXT NOT NULL, t INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS client_audits_client_t ON client_audits (client, t)");
    });
  }

  /** Atomically takes one audit from today's budget. */
  consume(cap: number): { allowed: boolean; used: number; cap: number } {
    const day = new Date().toISOString().slice(0, 10);
    const row = this.ctx.storage.sql
      .exec<{ count: number }>("SELECT count FROM usage WHERE day = ?", day)
      .toArray()[0];
    const used = row?.count ?? 0;
    if (used >= cap) return { allowed: false, used, cap };
    this.ctx.storage.sql.exec(
      "INSERT INTO usage (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1",
      day
    );
    this.ctx.storage.sql.exec("DELETE FROM usage WHERE day < date(?, '-30 days')", day);
    return { allowed: true, used: used + 1, cap };
  }

  /** Atomically takes one audit from this client's rolling hourly budget. */
  consumeClient(client: string, limit: number): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM client_audits WHERE t <= ?", now - HOUR_MS);
    const times = this.ctx.storage.sql
      .exec<{ t: number }>("SELECT t FROM client_audits WHERE client = ?", client)
      .toArray()
      .map((r) => r.t);
    const decision = rollingWindow(times, now, limit);
    if (decision.allowed) this.ctx.storage.sql.exec("INSERT INTO client_audits (client, t) VALUES (?, ?)", client, now);
    return decision;
  }
}
