import { DurableObject } from "cloudflare:workers";

/**
 * Global daily audit cap across all SiteAgents (one instance, "global").
 * Protects Browser Run hours from a public demo. The fixture is exempt.
 */
export class AuditQuota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, count INTEGER NOT NULL)");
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
}
