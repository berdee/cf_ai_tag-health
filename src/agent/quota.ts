import { DurableObject } from "cloudflare:workers";
import { type BudgetDecision, neuronBudget } from "../shared/neurons";
import { type CapBucket, HOUR_MS, dailyCap, rollingWindow } from "../shared/rate-limit";

/**
 * Audit budgets shared by all SiteAgents (one instance, "global"): a daily
 * cap across all sites with a reserve for the demo shop, and a per-client hourly limit
 * across all sites (clients are truncated IP hashes; raw IPs are never stored).
 */
const today = () => new Date().toISOString().slice(0, 10);

const ALLOCATION_REASON = "Workers AI's free daily allocation is used up (resets 00:00 UTC).";

export type AiStatus = {
  paused: boolean;
  /** allocation: Workers AI refused; budget: AI_DAILY_NEURON_BUDGET; chat: CHAT_DAILY_ANSWERS. */
  reason: "allocation" | "budget" | "chat" | null;
  neurons: number;
  budget: number;
  chatAnswers: number;
  chatCap: number;
  resetsAt: string;
};

export class AuditQuota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec("DROP TABLE IF EXISTS usage");
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS daily_usage (day TEXT NOT NULL, bucket TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, bucket))"
      );
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS client_audits (client TEXT NOT NULL, t INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS client_audits_client_t ON client_audits (client, t)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ai_usage (day TEXT PRIMARY KEY, neurons REAL NOT NULL)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ai_exhausted (day TEXT PRIMARY KEY)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS chat_daily (day TEXT PRIMARY KEY, count INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS client_chats (client TEXT NOT NULL, t INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS client_chats_client_t ON client_chats (client, t)");
    });
  }

  /** Atomically takes one audit from today's budget (see dailyCap). */
  consume(bucket: CapBucket, cap: number, reserve: number): { allowed: true } | { allowed: false; reason: string } {
    const day = new Date().toISOString().slice(0, 10);
    const used = { demo: 0, other: 0 };
    for (const row of this.ctx.storage.sql.exec<{ bucket: CapBucket; count: number }>(
      "SELECT bucket, count FROM daily_usage WHERE day = ?",
      day
    )) {
      used[row.bucket] = row.count;
    }
    const decision = dailyCap(used, bucket, cap, reserve);
    if (!decision.allowed) return decision;
    this.ctx.storage.sql.exec(
      "INSERT INTO daily_usage (day, bucket, count) VALUES (?, ?, 1) ON CONFLICT(day, bucket) DO UPDATE SET count = count + 1",
      day,
      bucket
    );
    this.ctx.storage.sql.exec("DELETE FROM daily_usage WHERE day < date(?, '-30 days')", day);
    return decision;
  }

  /**
   * Whether today's Workers AI budget (estimated neurons, all sites and steps)
   * has room for another call. Once Workers AI itself refuses (free daily
   * allocation used up), no more calls are made until 00:00 UTC.
   */
  aiBudget(budget: number): BudgetDecision {
    const day = today();
    const used = this.neuronsUsed(day);
    if (this.exhausted(day)) return { allowed: false, used, reason: ALLOCATION_REASON };
    return neuronBudget(used, budget);
  }

  /** Workers AI refused a call for quota reasons: pause AI until the next UTC day. */
  markExhausted() {
    const day = today();
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO ai_exhausted (day) VALUES (?)", day);
    this.ctx.storage.sql.exec("DELETE FROM ai_exhausted WHERE day < ?", day);
  }

  /** Atomically takes one AI chat answer from today's global allowance. */
  consumeChatDaily(cap: number): { allowed: boolean } {
    const day = today();
    const used = this.chatAnswers(day);
    if (cap > 0 && used >= cap) return { allowed: false };
    this.ctx.storage.sql.exec(
      "INSERT INTO chat_daily (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1",
      day
    );
    this.ctx.storage.sql.exec("DELETE FROM chat_daily WHERE day < date(?, '-30 days')", day);
    return { allowed: true };
  }

  /** For the "AI paused" banner (/api/ai-status). */
  aiStatus(budget: number, chatCap: number): AiStatus {
    const day = today();
    const neurons = Math.round(this.neuronsUsed(day));
    const chatAnswers = this.chatAnswers(day);
    const reason = this.exhausted(day)
      ? "allocation"
      : !neuronBudget(neurons, budget).allowed
        ? "budget"
        : chatCap > 0 && chatAnswers >= chatCap
          ? "chat"
          : null;
    const resetsAt = new Date(`${day}T00:00:00Z`).getTime() + 86_400_000;
    return { paused: reason !== null, reason, neurons, budget, chatAnswers, chatCap, resetsAt: new Date(resetsAt).toISOString() };
  }

  private neuronsUsed(day: string): number {
    return this.ctx.storage.sql.exec<{ neurons: number }>("SELECT neurons FROM ai_usage WHERE day = ?", day).toArray()[0]?.neurons ?? 0;
  }

  private chatAnswers(day: string): number {
    return this.ctx.storage.sql.exec<{ count: number }>("SELECT count FROM chat_daily WHERE day = ?", day).toArray()[0]?.count ?? 0;
  }

  private exhausted(day: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM ai_exhausted WHERE day = ?", day).toArray().length > 0;
  }

  /** Adds one call's estimated neurons to today's total. */
  recordNeurons(neurons: number) {
    if (!(neurons > 0)) return;
    const day = today();
    this.ctx.storage.sql.exec(
      "INSERT INTO ai_usage (day, neurons) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET neurons = neurons + excluded.neurons",
      day,
      neurons
    );
    this.ctx.storage.sql.exec("DELETE FROM ai_usage WHERE day < date(?, '-30 days')", day);
  }

  /** Atomically takes one audit from this client's rolling hourly budget. */
  consumeClient(client: string, limit: number): { allowed: boolean; retryAfterSeconds: number } {
    return this.take("client_audits", client, limit);
  }

  /** Same for chat messages answered by the model (Workers AI neurons are a shared daily budget). */
  consumeChat(client: string, limit: number): { allowed: boolean; retryAfterSeconds: number } {
    return this.take("client_chats", client, limit);
  }

  private take(table: "client_audits" | "client_chats", client: string, limit: number) {
    const now = Date.now();
    this.ctx.storage.sql.exec(`DELETE FROM ${table} WHERE t <= ?`, now - HOUR_MS);
    const times = this.ctx.storage.sql
      .exec<{ t: number }>(`SELECT t FROM ${table} WHERE client = ?`, client)
      .toArray()
      .map((r) => r.t);
    const decision = rollingWindow(times, now, limit);
    if (decision.allowed) this.ctx.storage.sql.exec(`INSERT INTO ${table} (client, t) VALUES (?, ?)`, client, now);
    return decision;
  }
}
