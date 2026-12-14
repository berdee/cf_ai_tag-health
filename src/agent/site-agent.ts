import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { type Connection, type ConnectionContext, callable, getAgentByName, getCurrentAgent } from "agents";
import {
  type UIMessage,
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateText,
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
import { APPLY_FIX_TOOL, type ApprovalDecision, answeredApprovals, fixtureChangeFor, gateApplyFix } from "../shared/approval";
import {
  SAVED_ANSWER_NOTE,
  fillMeasuredValues,
  findingsFingerprint,
  findingsMeasuredValues,
  questionKey,
  slotMeasuredValues,
  suggestedQuestions
} from "../shared/chat-cache";
import { priorityOrder } from "../shared/priority";
import { type AuditDiff, diffAudits } from "../shared/audit-diff";
import { type AuditEvidence, DEFAULT_SITE_CONFIG, type Json, type SiteConfig } from "../shared/evidence";
import { isDemoThreadName, isHomeName, siteKey } from "../shared/site";
import { type AuditRow, type AuditSummary, type AuditTrigger, type FindingRow, SiteDb } from "./db";
import type { FindingToExplain } from "./explain";
import { aiModel } from "./model";
import { CHAT_PAUSED_TEXT, HOME_PROMPT, SYSTEM_PROMPT, chatUnavailableText, findingsContext } from "./prompts";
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
/** After a verified fix, the demo shop puts its bugs back so the next visitor sees the full demo. */
const DEMO_RESET_AFTER_FIX_SECONDS = 600;

/** What the chat needs from a site; a demo thread gets it from the demo shop's agent over RPC. */
export type ChatContext = { host: string; audit: AuditView | null; findings: FindingView[]; fingerprint: string };

export type CreateFixResult =
  | { ok: false; error: string }
  | { ok: true; fixId: string; text: string; applyable: boolean; findingKey: string };

/** The site-side operations a chat turn uses (the agent itself, or the demo shop's stub). */
interface ChatSite {
  chatContext(): ChatContext | Promise<ChatContext>;
  cachedAnswer(fingerprint: string, key: string): (string | null) | Promise<string | null>;
  saveAnswer(fingerprint: string, key: string, text: string): void | Promise<void>;
  requestAudit(rawUrl: string | undefined, trigger: AuditTrigger, caller: Caller): Promise<StartAuditResult>;
  createFix(findingId: string): CreateFixResult | Promise<CreateFixResult>;
  fixIsProposed(fixId: string): boolean | Promise<boolean>;
  decideFix(decision: ApprovalDecision, notify: string): Promise<FixDecisionResult>;
}

/** apply_fix tool output plus the chat text (see applyFixLine for the card). */
export type FixDecisionResult = { output: { applied: boolean; reason?: string; verifyAuditId?: string | null }; text: string };

function chatSystem(ctx: ChatContext): string {
  return SYSTEM_PROMPT(ctx.host, findingsContext(ctx.audit, ctx.findings));
}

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
  /** Demo shop only: suggested questions, answered from saved answers when possible. */
  suggestions: string[];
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
      suggestions: this.isFixture ? this.suggestions() : [],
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

  /** "fix PF-1" (site side): stores the proposal; the chat asks for approval if it can be applied. */
  createFix(findingId: string): CreateFixResult {
    const f = this.findOpen(findingId);
    const proposal = this.proposalFor(findingId);
    if (!f || "error" in proposal) return { ok: false, error: "error" in proposal ? proposal.error : `No open finding ${findingId}.` };
    const fixId = `fix_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    this.db.insertFix(fixId, this.name, f, proposal);
    return { ok: true, fixId, text: fixProposalMarkdown(fixId, proposal), applyable: proposal.applyable, findingKey: proposal.findingKey };
  }

  fixIsProposed(fixId: string): boolean {
    return this.db.fix(fixId)?.status === "proposed";
  }

  /** Chat side of "fix PF-1": the proposal text plus an apply_fix approval request when applicable. */
  private async fixProposalResponse(site: ChatSite, findingId: string): Promise<Response> {
    const fix = await site.createFix(findingId);
    if (!fix.ok) return textResponse(fix.error);
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        const id = crypto.randomUUID();
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: fix.text });
        writer.write({ type: "text-end", id });
        if (!fix.applyable) return;
        const toolCallId = `call_${fix.fixId}`;
        writer.write({
          type: "tool-input-available",
          toolCallId,
          toolName: APPLY_FIX_TOOL,
          input: { fix_id: fix.fixId, finding: fix.findingKey, change: "Demo shop: switch the consent banner to the reserved-space overlay" }
        });
        writer.write({ type: "tool-approval-request", approvalId: `approval_${fix.fixId}`, toolCallId });
      }
    });
    return createUIMessageStreamResponse({ stream });
  }

  /** Handles the user's Approve / Reject click on an apply_fix request (once per fix). */
  private async handleFixDecision(site: ChatSite): Promise<Response | null> {
    for (const decision of answeredApprovals(this.messages)) {
      if (!(await site.fixIsProposed(decision.fixId))) continue;
      const result = await site.decideFix(decision, this.name);
      return this.toolResultResponse(decision.toolCallId, result.output, result.text);
    }
    return null;
  }

  /** Site side of an Approve / Reject: gate, apply through the fixture admin API, start the verification audit. */
  async decideFix(decision: ApprovalDecision, notify: string): Promise<FixDecisionResult> {
    const fix = this.db.fix(decision.fixId);
    const gate = gateApplyFix({ decision, fix, findingOpen: fix ? this.db.isOpen(fix.findingKey) : false, now: Date.now() });
    if (!gate.ok) {
      if (fix && !decision.approved) this.db.setFixStatus(fix.id, "rejected");
      return { output: { applied: false, reason: gate.reason }, text: `Not applied: ${gate.reason}` };
    }
    const change = fixtureChangeFor(fix!.proposal.applyVia);
    if (!change) return { output: { applied: false, reason: "No wired fix" }, text: "Not applied: this fix is proposal-only." };
    const applied = await this.fixtureAdmin(change.path, change.body);
    if (!applied.ok) return { output: { applied: false, reason: applied.error }, text: `Could not apply the fix: ${applied.error}` };
    const audit = await this.requestAudit(undefined, "verify", SYSTEM);
    this.db.setFixStatus(fix!.id, "applied", audit.ok ? audit.auditId : undefined);
    if (notify !== this.name) this.db.setFixNotify(fix!.id, notify);
    this.refreshState();
    return {
      output: { applied: true, verifyAuditId: audit.ok ? audit.auditId : null },
      text: audit.ok
        ? `Applied \`${fix!.id}\` to the demo shop. Re-auditing now (\`${audit.auditId}\`) to check that ${fix!.findingKey} is resolved.`
        : `Applied \`${fix!.id}\`, but the verification audit did not start: ${audit.error} Press Re-run audit to verify.`
    };
  }

  private async reportFixVerification(audit: AuditRow) {
    const fixId = this.db.fixVerifiedBy(audit.id);
    const fix = fixId ? this.db.fix(fixId) : null;
    if (!fix) return this.postToChat(auditReportMarkdown(audit, this.db.openFindings(), this.env.MODEL));
    const stillOpen = this.db.isOpen(fix.findingKey);
    this.db.setFixStatus(fix.id, stillOpen ? "failed" : "verified");
    if (!stillOpen && this.isFixture) {
      for (const t of this.getSchedules({ type: "delayed" })) if (t.callback === "refreshDemo") await this.cancelSchedule(t.id);
      await this.schedule(DEMO_RESET_AFTER_FIX_SECONDS, "refreshDemo");
    }
    this.refreshState();
    const text = stillOpen
      ? `**Fix ${fix.id} did not resolve ${fix.findingKey}.** The verification audit \`${audit.id}\` still sees it; see the Findings panel.`
      : `**Fix verified:** ${fix.findingKey} is resolved in audit \`${audit.id}\` (deterministic re-check).${
          this.isFixture ? ` The demo shop resets itself in ${DEMO_RESET_AFTER_FIX_SECONDS / 60} minutes, so the next visitor sees every bug again.` : ""
        }`;
    await this.postToChat(text);
    const notify = this.db.fixNotify(fix.id);
    if (notify && isDemoThreadName(notify)) {
      const thread = await getAgentByName(this.env.SiteAgent, notify);
      await thread.postNotice(text).catch((err: unknown) =>
        console.warn(JSON.stringify({ event: "fix_notify", ok: false, thread: notify, error: String(err).slice(0, 300) }))
      );
    }
  }

  /** A demo thread is told the verification result of the fix it applied. */
  async postNotice(text: string) {
    if (isDemoThreadName(this.name)) await this.postToChat(text);
  }

  private toolResultResponse(toolCallId: string, output: FixDecisionResult["output"], text: string): Response {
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

  // ------------------------------------------------------- chat site ops

  /** Findings for the chat's system prompt (RPC target for demo threads). */
  chatContext(): ChatContext {
    const findings = this.db.openFindings().map(toFindingView);
    return { host: this.name, audit: this.state.audit, findings, fingerprint: findingsFingerprint(findings) };
  }

  chatContextJson(): string {
    return JSON.stringify(this.chatContext());
  }

  /** Saved answers keep measured values as slots, filled from the current findings (see slotMeasuredValues). */
  cachedAnswer(fingerprint: string, key: string): string | null {
    const saved = this.db.cachedAnswer(fingerprint, key);
    return saved && fillMeasuredValues(saved, findingsMeasuredValues(this.db.openFindings()));
  }

  saveAnswer(fingerprint: string, key: string, text: string) {
    this.db.saveAnswer(fingerprint, key, slotMeasuredValues(text, findingsMeasuredValues(this.db.openFindings()), { distinctive: true }));
  }

  private suggestions(): string[] {
    return suggestedQuestions(priorityOrder(this.db.openFindings().map(toFindingView)).map((f) => f.key));
  }

  /**
   * Called by AuditWorkflow (suggested_answers step), demo shop only: answers the
   * suggested questions once per findings fingerprint, so clicking one costs no AI call.
   */
  async pregenerateSuggestions(): Promise<number> {
    if (!this.isFixture) return 0;
    const ctx = this.chatContext();
    let saved = 0;
    let reused = 0;
    for (const question of this.suggestions()) {
      const key = questionKey(question);
      if (!key) continue;
      if (this.db.cachedAnswer(ctx.fingerprint, key)) {
        reused++;
        continue;
      }
      try {
        const { text } = await generateText({ model: aiModel(this.env, "chat"), system: chatSystem(ctx), prompt: question });
        if (text.trim()) {
          this.saveAnswer(ctx.fingerprint, key, text.trim());
          saved++;
        }
      } catch (err) {
        // Over budget or quota: the rest are answered (and saved) when someone asks.
        console.warn(JSON.stringify({ event: "suggested_answers", ok: false, error: String(err).slice(0, 300) }));
        break;
      }
    }
    console.log(JSON.stringify({ event: "suggested_answers", ok: true, fingerprint: ctx.fingerprint, saved, reused }));
    return saved;
  }

  /** The site a chat turn works on: this agent, or the demo shop's agent for a per-browser demo thread. */
  private async chatSite(): Promise<ChatSite> {
    const host = this.fixtureHost;
    if (!isDemoThreadName(this.name) || !host) return this;
    const demo = await getAgentByName(this.env.SiteAgent, host);
    return {
      // JSON over RPC: evidence is a recursive Json type the RPC typings cannot follow.
      chatContext: async () => JSON.parse(await demo.chatContextJson()) as ChatContext,
      cachedAnswer: (fingerprint, key): Promise<string | null> => demo.cachedAnswer(fingerprint, key),
      saveAnswer: (fingerprint, key, text): Promise<void> => demo.saveAnswer(fingerprint, key, text),
      requestAudit: (rawUrl, trigger, caller): Promise<StartAuditResult> => demo.requestAudit(rawUrl, trigger, caller),
      createFix: (findingId): Promise<CreateFixResult> => demo.createFix(findingId),
      fixIsProposed: (fixId): Promise<boolean> => demo.fixIsProposed(fixId),
      decideFix: (decision, notify): Promise<FixDecisionResult> => demo.decideFix(decision, notify)
    };
  }

  // ------------------------------------------------------------------ chat

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const site = await this.chatSite();
    // Approve / Reject on an apply_fix request: handled without the LLM.
    const decided = await this.handleFixDecision(site);
    if (decided) return decided;

    // Deterministic fast paths: "audit <url>" and "fix <id>" never depend on LLM tool calling.
    const last = this.messages.at(-1);
    const lastText =
      last?.role === "user"
        ? last.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim()
        : "";
    const isHome = isHomeName(this.name);
    const command = lastText.match(AUDIT_COMMAND);
    const fixCommand = isHome ? null : lastText.match(FIX_COMMAND);
    if (lastText && isStatusChangeRequest(lastText)) return textResponse(statusChangeRefusal(lastText));
    if (fixCommand) return this.fixProposalResponse(site, fixCommand[2] ? `${fixCommand[1]}:${fixCommand[2]}` : fixCommand[1]);
    if (command) {
      const result = await site.requestAudit(command[1], "chat", this.currentCaller());
      return textResponse(
        result.ok
          ? `Started audit \`${result.auditId}\` of ${result.target}. It takes about 30 seconds; findings will appear in the panel.`
          : result.error
      );
    }

    // Saved answer for the same question about the same findings: no model call, no quota.
    const ctx = isHome ? null : await site.chatContext();
    const key = ctx ? questionKey(lastText) : null;
    if (ctx && key) {
      const saved = await site.cachedAnswer(ctx.fingerprint, key);
      if (saved) return textResponse(`${saved}\n\n${SAVED_ANSWER_NOTE}`);
    }

    // Free-tier budget: paused (allocation, neuron budget or daily answers used up), then
    // per-IP hourly and global daily caps on AI chat answers.
    const quota = this.env.AUDIT_QUOTA.getByName("global");
    const chatCap = Number(this.env.CHAT_DAILY_ANSWERS ?? "30");
    if ((await quota.aiStatus(Number(this.env.AI_DAILY_NEURON_BUDGET ?? "9000"), chatCap)).paused) return textResponse(CHAT_PAUSED_TEXT);
    const caller = this.currentCaller();
    if (caller.kind === "user") {
      const limit = Number(this.env.CHAT_MESSAGES_PER_IP_PER_HOUR ?? "10");
      const perClient = await quota.consumeChat(caller.client, limit);
      if (!perClient.allowed) {
        return textResponse(
          `Chat limit: ${limit} AI answers per hour from your network. Try again in ${Math.ceil(perClient.retryAfterSeconds / 60)} min; suggested questions, the findings panel, \`fix <id>\` and Audit still work.`
        );
      }
    }
    if (!(await quota.consumeChatDaily(chatCap)).allowed) return textResponse(CHAT_PAUSED_TEXT);

    const result = streamText({
      model: aiModel(this.env, "chat"),
      system: ctx ? chatSystem(ctx) : HOME_PROMPT,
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
        let failed = false;
        for await (const chunk of result.toUIMessageStream({ onError: (err) => String(err) })) {
          if (chunk.type !== "error") {
            writer.write(chunk);
            continue;
          }
          failed = true;
          const id = crypto.randomUUID();
          writer.write({ type: "text-start", id });
          writer.write({ type: "text-delta", id, delta: chatUnavailableText(chunk.errorText) });
          writer.write({ type: "text-end", id });
        }
        if (failed) await quota.releaseChatDaily();
        if (failed || !ctx || !key) return;
        const text = (await result.text).trim();
        if (text.length > 40) await site.saveAnswer(ctx.fingerprint, key, text);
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
