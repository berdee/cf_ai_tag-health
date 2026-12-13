import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { type Connection, type ConnectionContext, callable, getCurrentAgent } from "agents";
import {
  type UIMessage,
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  pruneMessages,
  streamText
} from "ai";
import type { CheckResult, Severity } from "../checks";
import { type FixProposal, proposeFix } from "../checks/fixes";
import {
  ANON_CALLER,
  type Caller,
  auditPermission,
  callerFromHeaders,
  configPermission,
  webhookPermission
} from "../shared/access";
import { APPLY_FIX_TOOL, answeredApprovals, fixtureChangeFor, gateApplyFix } from "../shared/approval";
import { type AuditDiff, diffAudits } from "../shared/audit-diff";
import { type AuditEvidence, DEFAULT_SITE_CONFIG, type Json, type SiteConfig } from "../shared/evidence";
import { isHomeName, siteKey } from "../shared/site";
import { type AuditRow, type AuditSummary, type AuditTrigger, type FindingRow, SiteDb } from "./db";
import type { FindingToExplain } from "./explain";
import { aiModel } from "./model";
import { HOME_PROMPT, SYSTEM_PROMPT, chatUnavailableText, findingsContext } from "./prompts";
import { auditReportMarkdown, fixProposalMarkdown, scoutReportMarkdown } from "./report";
import { type ConfigureResult, mergeSiteConfig } from "../shared/site-config";
import { stripInlineToolCallsTransform } from "../shared/tool-text";
import { checkTarget } from "./target";
import { isStatusChangeRequest, statusChangeRefusal } from "../shared/status-request";
import { explainJson, findOpenIn, findingKey, findingsJson, notOpenError } from "./tool-json";


/** Matches fixtures/broken-shop (see its x-tag-gateway / x-zaraz-path meta tags). */
const FIXTURE_SITE_CONFIG: SiteConfig = {
  gatewayPath: "/gtag-gw",
  gatewaySetUpTag: false,
  zaraz: "on",
  zarazPath: "/zr/i.js",
  ecommercePath: "/checkout?test=purchase",
  consentMode: "advanced"
};

const SYSTEM: Caller = { kind: "system" };
/** Daily at 06:00 UTC. */
const SCOUT_CRON = "0 6 * * *";
/** Demo shop only: reset to broken mode and save a fresh audit, so "Try the demo shop" never needs one. */
const DEMO_REFRESH_CRON = "30 5 * * *";
/** Chat turns sent to the model (Llama 3.3 has a 24k-token window). */
const CHAT_HISTORY_MESSAGES = 8;
const FIX_COMMAND = /^\s*\/?(?:propose\s+)?fix\s+([a-z]{2,3}-\d+)(?::(\S+))?\s*$/i;

const AUDIT_COMMAND = /^\s*\/?audit\b\s*(\S+)?\s*$/i;
const STALE_RUNNING_MS = 5 * 60_000;

export interface FindingView {
  key: string;
  id: string;
  subject: string;
  severity: Severity;
  title: string;
  expected: string;
  actual: string;
  evidence: { [key: string]: Json };
  firstSeen: number;
  lastSeen: number;
  /** LLM-written (or template) explanation; never affects status. */
  explanation: string | null;
  explanationSource: "llm" | "template" | null;
}

export interface AuditView {
  id: string;
  status: AuditRow["status"];
  trigger: AuditTrigger;
  target: string;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  summary: AuditSummary | null;
  progress: { step?: string; percent?: number } | null;
}

export interface SiteState {
  host: string;
  isHome: boolean;
  siteUrl: string | null;
  isFixture: boolean;
  config: SiteConfig;
  /** Daily scout; webhook is only shown as configured or not. */
  watch: { schedule: "daily" | "off"; webhook: boolean };
  /** Workers AI model id (MODEL), for the explanation labels. */
  model: string;
  /** Demo shop only: next automatic reset + saved audit (ISO), so visitors never need to run one. */
  demoRefresh: string | null;
  audit: AuditView | null;
  findings: FindingView[];
}

export type StartAuditResult = { ok: true; auditId: string; target: string } | { ok: false; error: string };
export type WatchResult = { ok: true; schedule: "daily" | "off"; nextRun: string | null } | { ok: false; error: string };

type ConnectionState = { caller?: Caller };

function toFindingView(f: FindingRow): FindingView {
  return {
    key: f.subject ? `${f.id}:${f.subject}` : f.id,
    id: f.id,
    subject: f.subject,
    severity: f.severity,
    title: f.title,
    expected: f.expected,
    actual: f.actual,
    evidence: JSON.parse(f.evidence_json),
    firstSeen: f.first_seen,
    lastSeen: f.last_seen,
    explanation: f.explanation_md,
    explanationSource: f.explanation_source
  };
}


function textMessage(text: string): UIMessage {
  return { id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text }] };
}

/** Streams a fixed text reply without calling the LLM. */
function textResponse(text: string): Response {
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      const id = crypto.randomUUID();
      writer.write({ type: "text-start", id });
      writer.write({ type: "text-delta", id, delta: text });
      writer.write({ type: "text-end", id });
    }
  });
  return createUIMessageStreamResponse({ stream });
}

/**
 * One SiteAgent instance per audited site, addressed by hostname
 * (`/agents/site-agent/<hostname>`). Chat history, audits and findings for
 * that site all live in this Durable Object's SQLite.
 */
export class SiteAgent extends AIChatAgent<Env, SiteState> {
  maxPersistedMessages = 200;
  private db!: SiteDb;
  private progress: AuditView["progress"] = null;

  async onStart() {
    this.db = new SiteDb(this.ctx.storage.sql);
    this.db.migrate();
    this.refreshState();
    if (this.isFixture) await this.ensureDemoRefresh();
  }

  /** Keeps a saved demo audit available without any visitor starting one (no visitor quota). */
  private async ensureDemoRefresh() {
    const schedules = (await this.listSchedules()).filter((s) => s.callback === "refreshDemo");
    if (!schedules.some((s) => s.type === "cron")) await this.schedule(DEMO_REFRESH_CRON, "refreshDemo");
    if (!this.db.latestAudit() && !schedules.some((s) => s.type !== "cron")) await this.schedule(1, "refreshDemo");
    this.refreshState();
  }

  /** Scheduled: put every demo bug back, then audit as the system (not a visitor). */
  async refreshDemo() {
    const reset = await this.fixtureAdmin("reset", { mode: "broken" });
    if (!reset.ok) console.warn(JSON.stringify({ event: "demo_refresh", ok: false, error: reset.error }));
    const result = await this.requestAudit(undefined, "scout", SYSTEM);
    console.log(JSON.stringify({ event: "demo_refresh", ok: result.ok, ...(result.ok ? { auditId: result.auditId } : { error: result.error }) }));
  }

  /** Identity headers come from the Worker (src/server.ts), never from the client directly. */
  async onConnect(connection: Connection<ConnectionState>, ctx: ConnectionContext) {
    connection.setState({ caller: callerFromHeaders(ctx.request.headers) });
    return super.onConnect(connection, ctx);
  }

  /** Caller of the current WebSocket message (chat or @callable). */
  private currentCaller(): Caller {
    const { connection } = getCurrentAgent();
    return (connection?.state as ConnectionState | null)?.caller ?? ANON_CALLER;
  }

  private get isFixture(): boolean {
    return this.name === this.fixtureHost;
  }

  private get fixtureHost(): string | null {
    return siteKey(this.env.FIXTURE_ORIGIN ?? "");
  }

  private get siteConfig(): SiteConfig {
    return this.db.siteConfig(this.name) ?? (this.name === this.fixtureHost ? FIXTURE_SITE_CONFIG : DEFAULT_SITE_CONFIG);
  }

  private refreshState() {
    const latest = this.db.latestAudit();
    this.setState({
      host: this.name,
      isHome: isHomeName(this.name),
      siteUrl: this.db.siteUrl(this.name) ?? (this.name === this.fixtureHost ? this.env.FIXTURE_ORIGIN : null),
      isFixture: this.name === this.fixtureHost,
      config: this.siteConfig,
      watch: (() => {
        const w = this.db.watch(this.name);
        return { schedule: w.cron ? "daily" : "off", webhook: Boolean(w.webhook) };
      })(),
      model: this.env.MODEL,
      demoRefresh: (() => {
        const next = this.getSchedules({ type: "cron" }).find((t) => t.callback === "refreshDemo");
        return next ? new Date(next.time * 1000).toISOString() : null;
      })(),
      audit: latest
        ? {
            id: latest.id,
            status: latest.status,
            trigger: latest.trigger,
            target: latest.target,
            startedAt: latest.started_at,
            finishedAt: latest.finished_at,
            error: latest.error,
            summary: latest.summary_json ? JSON.parse(latest.summary_json) : null,
            progress: latest.status === "running" ? this.progress : null
          }
        : null,
      findings: this.db.openFindings().map(toFindingView)
    });
  }

  // ---------------------------------------------------------------- audits

  /** Deterministic entry point for the "Audit" button (no LLM involved). */
  @callable()
  async startAudit(url?: string): Promise<StartAuditResult> {
    return this.requestAudit(url, "button", this.currentCaller());
  }

  /** Which checks apply (gateway path, Zaraz path, ecommerce test page). */
  @callable()
  async configureSite(patch: Partial<SiteConfig>, caller: Caller = this.currentCaller()): Promise<ConfigureResult> {
    if (isHomeName(this.name)) return { ok: false, error: "Open a site first." };
    const allowed = configPermission(caller);
    if (!allowed.ok) return { ok: false, error: allowed.reason };
    const result = mergeSiteConfig(this.siteConfig, patch ?? {});
    if (result.ok) {
      this.db.setSiteConfig(this.name, result.config);
      this.refreshState();
    }
    return result;
  }

  /**
   * Every audit goes through here. Order: who may audit this site, target
   * safety, one audit at a time, per-site cooldown, per-IP hourly limit, then
   * the global daily cap. System audits (scout, fix verification) skip the
   * per-IP limit; fix verification also skips the cooldown.
   */
  async requestAudit(
    rawUrl: string | undefined,
    trigger: AuditTrigger,
    caller: Caller,
    /** One-audit settings (MCP audit_site gateway_path / consent_mode); not stored. */
    overrides: Partial<SiteConfig> = {}
  ): Promise<StartAuditResult> {
    const host = this.name;
    if (isHomeName(host)) return { ok: false, error: "No site selected. Type `audit https://your-site.com` to audit a site." };
    const isFixture = this.isFixture;
    const allowed = auditPermission(caller, isFixture);
    if (!allowed.ok) return { ok: false, error: allowed.reason };
    const config = mergeSiteConfig(this.siteConfig, overrides);
    if (!config.ok) return { ok: false, error: config.error };
    const fallback = this.db.siteUrl(host) ?? (isFixture ? this.env.FIXTURE_ORIGIN : `https://${host}`);
    const raw = rawUrl?.trim() || fallback;
    const target = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;

    const targetHost = siteKey(target);
    if (targetHost !== host) {
      return { ok: false, error: `This agent audits ${host}. Open ?site=${targetHost} to audit ${targetHost}.` };
    }
    const checked = checkTarget(target, { allowPrivate: isFixture || this.env.ALLOW_PRIVATE_TARGETS === "true" });
    if (!checked.ok) return { ok: false, error: `Refusing to audit ${target}: ${checked.reason}` };

    const latest = this.db.latestAudit();
    const now = Date.now();
    if (latest?.status === "running" && now - latest.started_at < STALE_RUNNING_MS) {
      return { ok: false, error: `An audit is already running (${latest.id}).` };
    }
    const cooldownMs = Number(this.env.AUDIT_COOLDOWN_SECONDS ?? "120") * 1000;
    if (trigger !== "verify" && latest && now - latest.started_at < cooldownMs) {
      const wait = Math.ceil((cooldownMs - (now - latest.started_at)) / 1000);
      return { ok: false, error: `Cooldown: this site was audited recently. Try again in ${wait}s.` };
    }
    const quota = this.env.AUDIT_QUOTA.getByName("global");
    if (caller.kind === "user") {
      const limit = Number(this.env.AUDITS_PER_IP_PER_HOUR ?? "5");
      const perClient = await quota.consumeClient(caller.client, limit);
      if (!perClient.allowed) {
        return { ok: false, error: `Rate limit: ${limit} audits per hour from your network. Try again in ${perClient.retryAfterSeconds}s.` };
      }
    }
    const daily = await quota.consume(
      isFixture ? "demo" : "other",
      Number(this.env.DAILY_AUDIT_CAP ?? "50"),
      Number(this.env.DEMO_DAILY_RESERVE ?? "20")
    );
    if (!daily.allowed) return { ok: false, error: daily.reason };

    const auditId = `aud_${now.toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    this.db.upsertSite(host, checked.url.toString());
    this.db.insertAudit({ id: auditId, host, target: checked.url.toString(), trigger });
    this.progress = { step: "queued", percent: 0 };
    await this.runWorkflow(
      "AUDIT_WORKFLOW",
      { auditId, target: checked.url.toString(), config: config.config },
      { id: auditId }
    );
    this.refreshState();
    return { ok: true, auditId, target: checked.url.toString() };
  }

  /** Called by AuditWorkflow (score_and_store step). Idempotent. */
  async saveAudit(auditId: string, evidence: AuditEvidence, results: CheckResult[]) {
    this.db.completeAudit(auditId, this.name, evidence, results);
    this.refreshState();
  }

  /** Called by AuditWorkflow (llm_report step): findings that still need an explanation. */
  async findingsToExplain(): Promise<FindingToExplain[]> {
    return this.db.findingsNeedingExplanation().map((f) => ({
      key: findingKey(f),
      id: f.id as FindingToExplain["id"],
      subject: f.subject,
      severity: f.severity,
      title: f.title,
      expected: f.expected,
      actual: f.actual,
      evidence_json: f.evidence_json
    }));
  }

  /** Stores explanation text only; findings' pass/fail state is untouched. */
  async saveExplanations(items: { key: { id: string; subject: string }; text: string; source: "llm" | "template" }[]) {
    for (const item of items) this.db.saveExplanation(this.name, item.key, item.text, item.source);
    this.refreshState();
  }

  async onWorkflowProgress(_name: string, _id: string, progress: unknown) {
    this.progress = progress as AuditView["progress"];
    this.refreshState();
  }

  async onWorkflowComplete(_name: string, workflowId: string) {
    this.progress = null;
    this.refreshState();
    const audit = this.db.audit(workflowId);
    if (!audit) return;
    if (audit.trigger === "scout") return this.reportScout(audit);
    if (audit.trigger === "verify") return this.reportFixVerification(audit);
    await this.postToChat(auditReportMarkdown(audit, this.db.openFindings(), this.env.MODEL));
  }

  // ----------------------------------------------------------------- scout

  /** Diff of audit `to` (default: latest) against everything before it. */
  compareAudits(fromId?: string, toId?: string): AuditDiff | { error: string } {
    const snapshots = this.db.snapshots();
    const toIndex = toId ? snapshots.findIndex((a) => a.id === toId) : snapshots.length - 1;
    if (toIndex < 0) return { error: toId ? `Unknown audit ${toId}` : "No completed audits yet." };
    let history = snapshots.slice(0, toIndex);
    if (fromId) {
      const fromIndex = history.findIndex((a) => a.id === fromId);
      if (fromIndex < 0) return { error: `Audit ${fromId} is not a completed audit before ${snapshots[toIndex].id}.` };
      history = history.slice(0, fromIndex + 1);
    }
    return diffAudits(history, snapshots[toIndex]);
  }

  private async reportScout(audit: AuditRow) {
    const diff = this.compareAudits(undefined, audit.id);
    if ("error" in diff) return this.postToChat(`**Scout** ${diff.error}`);
    await this.postToChat(scoutReportMarkdown(audit, diff, this.db.openFindings(), this.env.MODEL));
    const webhook = this.db.watch(this.name).webhook;
    if (webhook) {
      const body = JSON.stringify({ site: this.name, auditId: audit.id, target: audit.target, diff });
      await fetch(webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000)
      }).catch((err) =>
        console.warn(JSON.stringify({ event: "scout_webhook", ok: false, site: this.name, error: String(err).slice(0, 300) }))
      );
    }
  }

  /** Scheduled by watchSite (agent scheduler, cron). */
  async scout() {
    const result = await this.requestAudit(undefined, "scout", SYSTEM);
    if (!result.ok) await this.postToChat(`**Scout** skipped today's audit: ${result.error}`);
  }

  /** Turns the daily scout on or off (chat panel, MCP watch_site). */
  async watchSite(schedule: "daily" | "off", webhook: string | null, caller: Caller): Promise<WatchResult> {
    if (isHomeName(this.name)) return { ok: false, error: "Open a site first." };
    const allowed = auditPermission(caller, this.isFixture);
    if (!allowed.ok) return { ok: false, error: allowed.reason };
    if (schedule !== "daily" && schedule !== "off") return { ok: false, error: 'schedule must be "daily" or "off"' };
    if (webhook) {
      const hookAllowed = webhookPermission(caller);
      if (!hookAllowed.ok) return { ok: false, error: hookAllowed.reason };
      const checked = checkTarget(webhook, { allowPrivate: this.env.ALLOW_PRIVATE_TARGETS === "true" });
      if (!checked.ok || (checked.url.protocol !== "https:" && this.env.ALLOW_PRIVATE_TARGETS !== "true")) {
        return { ok: false, error: `Webhook must be a public https URL${checked.ok ? "" : `: ${checked.reason}`}` };
      }
    }
    for (const s of await this.listSchedules()) if (s.callback === "scout") await this.cancelSchedule(s.id);
    const url = this.db.siteUrl(this.name) ?? (this.isFixture ? this.env.FIXTURE_ORIGIN : `https://${this.name}`);
    let nextRun: string | null = null;
    if (schedule === "daily") {
      const task = await this.schedule(SCOUT_CRON, "scout");
      nextRun = new Date(task.time * 1000).toISOString();
    }
    this.db.setWatch(this.name, url, schedule === "daily" ? SCOUT_CRON : null, schedule === "daily" ? webhook : null);
    this.refreshState();
    return { ok: true, schedule, nextRun };
  }

  @callable()
  async setWatch(schedule: "daily" | "off"): Promise<WatchResult> {
    return this.watchSite(schedule, null, this.currentCaller());
  }

  /** Runs the scout audit now (same report as the daily run). */
  @callable()
  async runScoutNow(): Promise<StartAuditResult> {
    return this.requestAudit(undefined, "scout", this.currentCaller());
  }

  // ------------------------------------------------------------------ fixes

  private findOpen(findingId: string): FindingRow | null {
    return findOpenIn(this.db.openFindings(), findingId);
  }

  /** get_findings (MCP): JSON with stable finding ids. */
  findingsReport(since?: number) {
    const rows = since === undefined ? this.db.openFindings() : this.db.findingsSince(since);
    return findingsJson(this.name, this.db.latestAudit(), rows);
  }

  /** explain_finding (chat tool and MCP). */
  explainFindingJson(findingId: string) {
    const f = this.findOpen(findingId);
    return f ? explainJson(f) : notOpenError(this.db.openFindings(), findingId);
  }

  /** Read-only proposal (MCP propose_fix, chat tool). */
  proposalFor(findingId: string): FixProposal | { error: string } {
    const f = this.findOpen(findingId);
    if (!f) return notOpenError(this.db.openFindings(), findingId);
    return proposeFix({ id: f.id, subject: f.subject, evidence: JSON.parse(f.evidence_json) }, { isFixture: this.isFixture });
  }

  /** "fix PF-1": stores the proposal and, if the agent can apply it, asks for approval in chat. */
  private fixProposalResponse(findingId: string): Response {
    const f = this.findOpen(findingId);
    const proposal = this.proposalFor(findingId);
    if (!f || "error" in proposal) return textResponse("error" in proposal ? proposal.error : `No open finding ${findingId}.`);
    const fixId = `fix_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    this.db.insertFix(fixId, this.name, f, proposal);
    const text = fixProposalMarkdown(fixId, proposal);
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        const id = crypto.randomUUID();
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
        if (!proposal.applyable) return;
        const toolCallId = `call_${fixId}`;
        writer.write({
          type: "tool-input-available",
          toolCallId,
          toolName: APPLY_FIX_TOOL,
          input: { fix_id: fixId, finding: proposal.findingKey, change: "Demo shop: switch the consent banner to the reserved-space overlay" }
        });
        writer.write({ type: "tool-approval-request", approvalId: `approval_${fixId}`, toolCallId });
      }
    });
    return createUIMessageStreamResponse({ stream });
  }

  /** Handles the user's Approve / Reject click on an apply_fix request (once per fix). */
  private async handleFixDecision(): Promise<Response | null> {
    const decision = answeredApprovals(this.messages).find((d) => this.db.fix(d.fixId)?.status === "proposed");
    if (!decision) return null;
    const fix = this.db.fix(decision.fixId);
    const gate = gateApplyFix({ decision, fix, findingOpen: fix ? this.db.isOpen(fix.findingKey) : false, now: Date.now() });
    if (!gate.ok) {
      if (fix && !decision.approved) this.db.setFixStatus(fix.id, "rejected");
      return this.toolResultResponse(decision.toolCallId, { applied: false, reason: gate.reason }, `Not applied: ${gate.reason}`);
    }
    const change = fixtureChangeFor(fix!.proposal.applyVia);
    if (!change) return this.toolResultResponse(decision.toolCallId, { applied: false, reason: "No wired fix" }, "Not applied: this fix is proposal-only.");
    const applied = await this.fixtureAdmin(change.path, change.body);
    if (!applied.ok) {
      return this.toolResultResponse(decision.toolCallId, { applied: false, reason: applied.error }, `Could not apply the fix: ${applied.error}`);
    }
    const audit = await this.requestAudit(undefined, "verify", SYSTEM);
    this.db.setFixStatus(fix!.id, "applied", audit.ok ? audit.auditId : undefined);
    this.refreshState();
    return this.toolResultResponse(
      decision.toolCallId,
      { applied: true, verifyAuditId: audit.ok ? audit.auditId : null },
      audit.ok
        ? `Applied \`${fix!.id}\` to the demo shop. Re-auditing now (\`${audit.auditId}\`) to check that ${fix!.findingKey} is resolved.`
        : `Applied \`${fix!.id}\`, but the verification audit did not start: ${audit.error} Press Audit to verify.`
    );
  }

  private async reportFixVerification(audit: AuditRow) {
    const fixId = this.db.fixVerifiedBy(audit.id);
    const fix = fixId ? this.db.fix(fixId) : null;
    if (!fix) return this.postToChat(auditReportMarkdown(audit, this.db.openFindings(), this.env.MODEL));
    const stillOpen = this.db.isOpen(fix.findingKey);
    this.db.setFixStatus(fix.id, stillOpen ? "failed" : "verified");
    this.refreshState();
    await this.postToChat(
      stillOpen
        ? `**Fix ${fix.id} did not resolve ${fix.findingKey}.** The verification audit \`${audit.id}\` still sees it; see the Findings panel.`
        : `**Fix verified:** ${fix.findingKey} is resolved in audit \`${audit.id}\` (deterministic re-check).`
    );
  }

  private toolResultResponse(toolCallId: string, output: { [key: string]: Json }, text: string): Response {
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        writer.write({ type: "tool-output-available", toolCallId, output });
        const id = crypto.randomUUID();
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
      }
    });
    return createUIMessageStreamResponse({ stream });
  }

  /** Fixture admin API (service binding in production). */
  private async fixtureAdmin(path: "flags" | "reset", body: object): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.isFixture) return { ok: false, error: "Only the demo shop can be changed by the agent." };
    if (!this.env.FIXTURE_ADMIN_TOKEN) return { ok: false, error: "FIXTURE_ADMIN_TOKEN is not set." };
    const url = `${this.env.FIXTURE_ORIGIN}/__admin/${path}`;
    const init = {
      method: "POST",
      headers: { authorization: `Bearer ${this.env.FIXTURE_ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body)
    };
    // workers.dev → workers.dev on one account needs the service binding (error 1042);
    // a local fixture (wrangler dev) is reached directly.
    const res = new URL(url).hostname.endsWith(".workers.dev") ? await this.env.FIXTURE.fetch(url, init) : await fetch(url, init);
    return res.ok ? { ok: true } : { ok: false, error: `fixture admin ${path}: ${res.status} ${(await res.text()).slice(0, 200)}` };
  }

  /** Puts every demo-shop bug back (so the fix loop can be replayed). */
  @callable()
  async resetDemo(): Promise<{ ok: boolean; error?: string }> {
    const result = await this.fixtureAdmin("reset", { mode: "broken" });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }

  async onWorkflowError(_name: string, workflowId: string, error: string) {
    this.db.failAudit(workflowId, error);
    this.progress = null;
    this.refreshState();
    await this.postToChat(`**Audit ${workflowId} failed.** ${error.slice(0, 500)}`);
  }

  /** Appends a deterministic assistant message (no LLM turn). */
  private async postToChat(text: string) {
    await this.waitUntilStable({ timeout: 30_000 });
    await this.persistMessages([...this.messages, textMessage(text)]);
  }

  // ------------------------------------------------------------------ chat

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // Approve / Reject on an apply_fix request: handled without the LLM.
    const decided = await this.handleFixDecision();
    if (decided) return decided;

    // Deterministic fast paths: "audit <url>" and "fix <id>" never depend on LLM tool calling.
    const last = this.messages.at(-1);
    const lastText =
      last?.role === "user"
        ? last.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim()
        : "";
    const command = lastText.match(AUDIT_COMMAND);
    const fixCommand = isHomeName(this.name) ? null : lastText.match(FIX_COMMAND);
    if (lastText && isStatusChangeRequest(lastText)) return textResponse(statusChangeRefusal(lastText));
    if (fixCommand) return this.fixProposalResponse(fixCommand[2] ? `${fixCommand[1]}:${fixCommand[2]}` : fixCommand[1]);
    if (command) {
      const result = await this.requestAudit(command[1], "chat", this.currentCaller());
      return textResponse(
        result.ok
          ? `Started audit \`${result.auditId}\` of ${result.target}. It takes about 30 seconds; findings will appear here and in the panel.`
          : result.error
      );
    }

    const caller = this.currentCaller();
    if (caller.kind === "user") {
      const limit = Number(this.env.CHAT_MESSAGES_PER_IP_PER_HOUR ?? "20");
      const budget = await this.env.AUDIT_QUOTA.getByName("global").consumeChat(caller.client, limit);
      if (!budget.allowed) {
        return textResponse(
          `Chat limit: ${limit} AI answers per hour from your network. Try again in ${Math.ceil(budget.retryAfterSeconds / 60)} min; the findings panel, \`fix <id>\` and Audit still work.`
        );
      }
    }

    const isHome = isHomeName(this.name);
    const findings = this.db.openFindings().map(toFindingView);
    const result = streamText({
      model: aiModel(this.env, "chat"),
      system: isHome ? HOME_PROMPT : SYSTEM_PROMPT(this.name, findingsContext(this.state.audit, findings)),
      // No LLM tools: with tools offered, Llama 3.3 on Workers AI often answers
      // with an empty step or filler after calling them, and everything it
      // needs is in the system prompt. Audits and fixes are the deterministic
      // `audit <url>` / `fix <id>` commands and the UI buttons.
      // Only recent turns (24k-token window); old tool parts and apply_fix cards are dropped.
      messages: pruneMessages({
        messages: await convertToModelMessages(
          this.messages
            .slice(-CHAT_HISTORY_MESSAGES)
            .map((m) => ({ ...m, parts: m.parts.filter((p) => p.type !== `tool-${APPLY_FIX_TOOL}`) }))
        ),
        toolCalls: "all"
      }),
      experimental_transform: stripInlineToolCallsTransform(),
      abortSignal: options?.abortSignal
    });

    // A failed model call (quota, outage) would otherwise end the reply with no text at all.
    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        for await (const chunk of result.toUIMessageStream({ onError: (err) => String(err) })) {
          if (chunk.type !== "error") {
            writer.write(chunk);
            continue;
          }
          const id = crypto.randomUUID();
          writer.write({ type: "text-start", id });
          writer.write({ type: "text-delta", id, delta: chatUnavailableText(chunk.errorText) });
          writer.write({ type: "text-end", id });
        }
      }
    });
    return createUIMessageStreamResponse({ stream });
  }

  // ------------------------------------------------------------- HTTP API

  /** /agents/site-agent/<host>/api/... (used by scripts and the e2e test). */
  async onRequest(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.match(/\/api\/(.+)$/)?.[1];
    const caller = callerFromHeaders(request.headers);
    if (path === "audit" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { url?: string };
      const result = await this.requestAudit(body.url, "api", caller);
      return Response.json(result, { status: result.ok ? 202 : 409 });
    }
    if (path === "scout" && request.method === "POST") {
      const result = await this.requestAudit(undefined, "scout", caller);
      return Response.json(result, { status: result.ok ? 202 : 409 });
    }
    if (path === "config" && request.method === "POST") {
      const result = await this.configureSite((await request.json().catch(() => ({}))) as Partial<SiteConfig>, caller);
      return Response.json(result, { status: result.ok ? 200 : 400 });
    }
    if (path === "compare" && request.method === "GET") {
      const q = new URL(request.url).searchParams;
      return Response.json(this.compareAudits(q.get("from") ?? undefined, q.get("to") ?? undefined));
    }
    if (path === "fixes" && request.method === "GET") {
      const id = new URL(request.url).searchParams.get("id");
      const fix = id ? this.db.fix(id) : null;
      return fix ? Response.json(fix) : Response.json({ error: "not found" }, { status: 404 });
    }
    if (path === "findings" && request.method === "GET") {
      return Response.json({ host: this.name, findings: this.db.openFindings().map(toFindingView) });
    }
    const auditMatch = path?.match(/^audits\/([\w-]+)(\/evidence)?$/);
    if (auditMatch && request.method === "GET") {
      const audit = auditMatch[1] === "latest" ? this.db.latestAudit() : this.db.audit(auditMatch[1]);
      if (!audit) return Response.json({ error: "not found" }, { status: 404 });
      if (auditMatch[2]) {
        const evidence = this.db.auditEvidence(audit.id);
        return evidence
          ? new Response(evidence, { headers: { "content-type": "application/json" } })
          : Response.json({ error: "no evidence yet" }, { status: 404 });
      }
      return Response.json({ ...audit, summary: audit.summary_json ? JSON.parse(audit.summary_json) : null });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
}
